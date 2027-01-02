import { isDeepStrictEqual } from "node:util";
import { tool } from "ai";
import { z } from "zod";
import type { EngineSettings } from "@myagent/protocol-sdk";
import { currentSandboxInstance, sandboxSignal, type SandboxInstance } from "./runtime/instance-pool.js";
import { taskSandbox } from "../context/task-sandbox.js";
import { engineSettings } from "../system/settings.js";
import type { ApprovalDecision } from "./approvals.js";
import { fullAccessAutoApproval } from "./policy.js";
import { isGuardianInspectionCommand } from "./approval-reviewer.js";
import { detectSandboxDenial } from "./denial-detector.js";
import { resolveEffectiveNetworkMode } from "./protected-subpaths.js";
import { sameTerminalProfile, terminalIsolation, terminalIsolationUnavailableMessage } from "./terminal-isolation.js";
import { runTerminalProcess } from "./terminal-process.js";
import { preserveValidationExit } from "../terminal/validation-command.js";
import { supportedLoginShell, terminalSessionHint } from "./terminal-launch.js";
import { captureTerminalRoots, TERMINAL_POLICY_CHANGED, withTerminalSession, type TerminalRequest } from "./terminal-session.js";
import type { BackgroundJobManager } from "./background-jobs.js";

function guardianEligible(settings: EngineSettings, command: string, cwd: string, extraRoots: string[]) {
  const { sandbox, approval } = settings;
  return process.platform === "linux" && sandbox.mode === "workspace-write" &&
    resolveEffectiveNetworkMode(sandbox) === "off" && terminalIsolation(sandbox) === "linux" &&
    approval.policy === "by-risk" && approval.reviewer === "codex-guardian" &&
    !extraRoots.length && !sandbox.extraWritableRoots.length && isGuardianInspectionCommand(command, cwd);
}

function refused(error: unknown, signal?: AbortSignal) {
  return signal?.aborted
    ? { exitCode: -1, status: "cancelled", output: "[Cancelled] 任务已取消，命令未执行" }
    : { exitCode: -1, status: "rejected", output: error instanceof Error ? error.message : String(error) };
}

type StdoutBroadcaster = (taskId: string, chunk: string, instance?: SandboxInstance) => void;

type CommandApprovalRequester = (params: {
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: "pty.execCommand";
  summary: string;
  payload: { command: string; rootPath: string; escalated?: true; justification?: string };
  escalated?: boolean;
  requireHuman?: boolean;
  desktopOnly?: boolean;
}, signal?: AbortSignal, shellConfined?: boolean, guardianTerminal?: boolean) => Promise<ApprovalDecision>;

export { buildChildEnv } from "./terminal-launch.js";

export class PtySandboxRunner {
  constructor(
    private broadcastStdout: StdoutBroadcaster,
    private requestApproval: CommandApprovalRequester
  ) {}

  public async runCommand(
    workspaceRoot: string, taskId: string, command: string, timeoutMs = 180_000, signal?: AbortSignal,
    extraRoots: string[] = [], scopedChild = false, requireConfinement = false, requireGuardian = false
  ) {
    try {
      const profile = engineSettings.get().sandbox;
      return await this.foreground(taskId, {
        profile, roots: captureTerminalRoots(profile, workspaceRoot, extraRoots), command, signal, requireConfinement,
        validateApproval: live => {
          if (requireGuardian && !guardianEligible(live, command, workspaceRoot, extraRoots)) {
            throw new Error("[Security] Guardian 终端授权或断网隔离已失效，命令未执行");
          }
        }
      }, timeoutMs, scopedChild);
    } catch (error) { return refused(error, signal); }
  }

  private async foreground(taskId: string, request: TerminalRequest, timeoutMs: number, scopedChild: boolean) {
    return withTerminalSession(request, async (launch, cwd) => {
      const instance = currentSandboxInstance();
      const result = await runTerminalProcess(launch, {
        cwd, timeoutMs, signal: request.signal, pipes: scopedChild && process.platform !== "win32",
        onData: data => this.broadcastStdout(taskId, data, instance)
      });
      const { output, termination, error } = result;
      if (error) return { exitCode: -1, output: `[Error] 终端启动失败：${error.message}` };
      if (termination) {
        const suffix = termination === "cancelled" ? "[Cancelled] 任务已取消，命令已退出" : "[Timeout] 命令执行超时，进程已退出";
        return { exitCode: -1, termination, output: output + "\n" + suffix };
      }
      const exitCode = result.code ?? -1;
      const backend = launch.backend ?? "none";
      const denial = request.escalated
        ? { denied: false as const }
        : detectSandboxDenial({
            exitCode, output, backend, mode: request.profile.mode, networkMode: resolveEffectiveNetworkMode(request.profile)
          });
      if (!denial.denied) return { exitCode, output, ...(request.escalated && { escalated: true }) };
      return {
        exitCode, output: output + `\n[SandboxDenied:${denial.category}] ${denial.reason}。${denial.hint}`,
        sandboxDenied: true, denialCategory: denial.category, sandboxBackend: backend, sandboxHint: denial.hint
      };
    });
  }

  public createExecTool(
    workspaceRoot: string,
    taskId: string,
    jobManager?: BackgroundJobManager,
    taskSignal?: AbortSignal,
    extraRoots: string[] = [],
    allowDetached = true
  ) {
    return tool({
      description:
        "在项目目录下执行 Shell 终端命令（用于运行测试、构建、安装依赖、真机/原生验证或检查环境）。" +
        "默认在系统 OS 沙箱内运行；若命令被沙箱拦截，或真机验证（iOS/Android/HarmonyOS）、模拟器、原生桌面启动（desktop:dev/tauri dev）、Xcode DerivedData/adb/CoreDevice 等确需本机宿主环境，可对单条命令传 escalated=true 与具体 justification 申请本机人工审批（仅本次生效，不修改全局沙箱设置）。" +
        "每次都是独立的非交互会话，临时环境变更不会跨调用保留。命令找不到时先检查 PATH 和初始化方式，不能据此断定未安装。" +
        terminalSessionHint() +
        (allowDetached ? "长命令可传 background=true，返回 jobId 供 job.status / job.output / job.kill 使用。"
          : "子任务只允许前台命令且不支持脱沙箱提权；请用 timeoutSec 设置所需的超时时间。"),
      parameters: z.object({
        command: z.string().transform(command => supportedLoginShell() ? preserveValidationExit(command) : command)
          .describe("要执行的完整 Shell 命令。测试或构建建议保留原始退出码，macOS bash/zsh 会在审批前为受支持的日志管道显式启用 pipefail。"),
        reason: z.string().optional().default("执行终端命令").describe("执行该命令的目的（可选）"),
        readOnly: z.boolean().optional().describe("独立只读检查可在同一轮发送多次调用并设为 true，每条命令都由系统限制为只读。需要写入或生成缓存时请省略。"),
        escalated: z.boolean().optional().describe("默认 false（沙箱内执行）。仅当命令被沙箱拦截或真机验证/模拟器/原生 GUI/工作区外工具链缓存确需在宿主机直接运行时设为 true；必须同时提供 justification，且每次需本机人工审批。"),
        justification: z.string().optional().describe("当 escalated=true 时必填：简洁说明为何此命令必须在沙箱外运行（例如：需访问 USB 真机与 Xcode CoreDevice 完成 iOS 真机验证）。"),
        background: z.boolean().optional().describe("长命令请设为 true：后台运行，立即返回 jobId，不受前台超时限制"),
        timeoutSec: z.number().optional().describe("前台命令超时秒数，默认 180，最大 600；background=true 时忽略")
      }),
      execute: ({ command, reason: rawReason, background, timeoutSec, readOnly, escalated, justification }) => taskSandbox.runConfined(readOnly ? "read-only" : undefined, async () => {
        const abortSignal = sandboxSignal(taskId, taskSignal);
        const reason = rawReason?.trim() || "执行终端命令";
        if (abortSignal?.aborted) {
          return { exitCode: -1, status: "cancelled", output: "任务已取消，命令未执行" };
        }
        if (background && !allowDetached) return { error: "子任务不能启动脱离当前执行的后台命令" };
        if (escalated && readOnly) {
          return { exitCode: -1, status: "rejected", output: "[Security] 不能同时指定 readOnly=true 和 escalated=true，命令未执行" };
        }
        // 是否需要人工确认由审批策略（设置页「构成」）统一判定：只读白名单 / 免审前缀自动放行并留审计
        const settings = engineSettings.get();
        if (readOnly && settings.sandbox.mode !== "read-only") {
          return { exitCode: -1, status: "rejected", output: "无法确认只读隔离，命令未执行" };
        }
        if (escalated && settings.sandbox.mode === "read-only") {
          return { exitCode: -1, status: "rejected", output: "[Security] 当前工作区为只读模式，禁止申请脱沙箱提权执行" };
        }
        const effectiveEscalated = Boolean(escalated) && settings.sandbox.mode !== "full-access";
        if (effectiveEscalated && !allowDetached) {
          return { exitCode: -1, status: "rejected", output: "[Security] 子任务不支持申请脱沙箱本机执行，请由主任务按需发起" };
        }
        const cleanJustification = typeof justification === "string" ? justification.trim().slice(0, 300) : "";
        if (effectiveEscalated && cleanJustification.length < 2) {
          return { exitCode: -1, status: "rejected", output: "申请 escalated=true 单次脱沙箱执行时，必须提供具体的 justification（说明为何需要本机/真机/宿主环境）" };
        }
        const isolation = terminalIsolation(settings.sandbox);
        if (isolation === "unavailable") {
          return { exitCode: -1, status: "rejected", output: terminalIsolationUnavailableMessage(settings.sandbox) };
        }
        const confined = !effectiveEscalated && isolation !== "unrestricted";
        const profile = structuredClone(settings.sandbox);
        let roots: TerminalRequest["roots"];
        try { roots = captureTerminalRoots(profile, workspaceRoot, extraRoots); }
        catch (error) { return refused(error, abortSignal); }
        const guardianTerminal = !effectiveEscalated && !background && allowDetached && guardianEligible(settings, command, workspaceRoot, extraRoots);
        const decision = await this.requestApproval({
          taskId,
          riskLevel: "high",
          actionType: "pty.execCommand",
          summary: effectiveEscalated
            ? `${background ? "后台脱沙箱执行" : "脱沙箱执行"}本机命令: ${command} (${cleanJustification})`
            : `${background ? "后台执行" : "执行"}终端命令: ${command} (${reason})`,
          payload: effectiveEscalated
            ? { command, rootPath: roots.primary.real, escalated: true, justification: cleanJustification }
            : { command, rootPath: roots.primary.real },
          ...(effectiveEscalated && { escalated: true, requireHuman: true, desktopOnly: true })
        }, taskSignal, confined, guardianTerminal);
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
        if (effectiveEscalated && (!decision.humanReviewed || !decision.escalatedApproved)) {
          return { exitCode: -1, status: "rejected", output: "[Security] 缺少本机人工脱沙箱授权，命令未执行" };
        }
        // Cancellation may occur while a command is waiting for human approval.
        if (abortSignal?.aborted) {
          return { exitCode: -1, status: "cancelled", output: "任务已取消，命令未执行" };
        }
        const authSettings = taskSandbox.commandMode() ? engineSettings.getTaskAuthorization() : settings;
        const validateApproval = (live: EngineSettings) => {
          const liveAuth = taskSandbox.commandMode() ? engineSettings.getTaskAuthorization() : live;
          if (effectiveEscalated && (live.sandbox.mode === "read-only" || liveAuth.sandbox.mode === "read-only")) {
            throw new Error(TERMINAL_POLICY_CHANGED);
          }
          const changed = decision.autoLocal ? !fullAccessAutoApproval(liveAuth) :
            authSettings.approval.policy !== liveAuth.approval.policy ||
            authSettings.approval.reviewer !== liveAuth.approval.reviewer ||
            !isDeepStrictEqual(authSettings.approval.allowedCommandPrefixes, liveAuth.approval.allowedCommandPrefixes);
          if (changed || (decision.conversationGrantCurrent && !decision.conversationGrantCurrent())) {
            throw new Error(TERMINAL_POLICY_CHANGED);
          }
          if (decision.reviewedConfinedTerminal && (!guardianTerminal || !guardianEligible(live, command, workspaceRoot, extraRoots))) {
            throw new Error("[Security] Guardian 终端授权与此次请求不匹配，命令未执行");
          }
        };
        try {
          const live = engineSettings.get();
          if (!sameTerminalProfile(profile, live.sandbox)) throw new Error(TERMINAL_POLICY_CHANGED);
          validateApproval(live);
          const request: TerminalRequest = {
            profile, command, roots, signal: abortSignal,
            requireConfinement: effectiveEscalated ? false : confined,
            ...(effectiveEscalated && { escalated: true }),
            validateApproval
          };
          if (background) {
            if (!jobManager) return { error: "当前环境未启用后台 job 系统" };
            const { jobId, pid } = await jobManager.start(taskId, request);
            return {
              status: "running", jobId, pid,
              ...(effectiveEscalated && { escalated: true }),
              hint: "用 job.status / job.output 查询进度与输出。后台作业独立运行，可用 job.kill 请求停止。"
            };
          }
          const timeoutMs = Math.min(Math.max((timeoutSec ?? 180) * 1000, 1000), 600_000);
          return await this.foreground(taskId, request, timeoutMs, !allowDetached);
        } catch (error) { return refused(error, abortSignal); }
      })
    });
  }
}
