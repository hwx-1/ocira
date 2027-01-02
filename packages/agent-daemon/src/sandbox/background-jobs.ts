import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";
import type { OsSandboxBackend, SandboxMode, SandboxNetworkMode } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb, type JobRow } from "../db/sqlite.js";
import { detectSandboxDenial } from "./denial-detector.js";
import { resolveEffectiveNetworkMode } from "./protected-subpaths.js";
import type { TerminalLaunch } from "./terminal-launch.js";
import { signalChild, terminalStdio } from "./terminal-process.js";
import { withTerminalSession, type TerminalRequest } from "./terminal-session.js";
import { nativeLaunchObserved } from "./native-launch.js";

type JobReceipt = { jobId: string; pid: number; logPath: string };
type JobSandboxMeta = { backend: OsSandboxBackend; mode: SandboxMode; networkMode: SandboxNetworkMode };

/**
 * 后台长命令 Job 系统：
 * - detached 启动（独立进程组），不受前台超时限制，daemon 的 WS 断开也不影响执行
 * - stdout/stderr 落盘日志文件，模型通过 job.output 增量拉取
 * - pid 持久化到 SQLite；daemon 重启后探活恢复：存活则继续轮询，死亡则标记 exited
 * - Linux 工作区作业与前台使用同一沙箱；关闭引擎会终止其命名空间
 */

type Broadcaster = (event: Record<string, unknown>) => void;
/** 活跃 job 数变化回调（用于防休眠引用计数） */
type ActivityHook = (delta: 1 | -1) => void;

const ORPHAN_POLL_INTERVAL_MS = 5_000;
const KILL_GRACE_MS = 5_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class BackgroundJobManager {
  /** Only a child started by this engine instance may be signalled. */
  private children = new Map<string, ChildProcess>();
  /** 上一进程遗留、只能靠 pid 探活的 job */
  private orphans = new Map<string, JobRow>();
  private orphanTimer: NodeJS.Timeout | null = null;
  private killRequested = new Set<string>();
  private killTimers = new Map<string, NodeJS.Timeout>();
  /** Per-job sandbox metadata for accurate post-exit sandbox denial diagnosis. */
  private sandboxMeta = new Map<string, JobSandboxMeta>();

  constructor(
    private broadcast: Broadcaster,
    private onActivityChange: ActivityHook = () => {},
    private onSettled?: (taskId: string, jobId: string) => void
  ) {
    this.recoverOnStartup();
  }

  /** daemon 重启恢复：running job 按 pid 探活分流 */
  private recoverOnStartup() {
    for (const job of daemonDb.listRunningJobs()) {
      if (job.pid && pidAlive(job.pid)) {
        this.orphans.set(job.id, job);
        this.onActivityChange(1);
      } else {
        daemonDb.updateJob(job.id, "interrupted", null);
      }
    }
    if (this.orphans.size > 0) {
      console.log(`[Jobs] 重启恢复: ${this.orphans.size} 个后台 job 仍在运行，继续跟踪`);
      this.orphanTimer = setInterval(() => this.pollOrphans(), ORPHAN_POLL_INTERVAL_MS);
      this.orphanTimer.unref();
    }
  }

  private pollOrphans() {
    for (const [jobId, job] of this.orphans) {
      if (job.pid && !pidAlive(job.pid)) {
        this.orphans.delete(jobId);
        // A stale PID cannot prove the command was killed or even that it was the same process.
        this.finishJob(jobId, job.taskId, "exited", null);
      }
    }
    if (this.orphans.size === 0 && this.orphanTimer) {
      clearInterval(this.orphanTimer);
      this.orphanTimer = null;
    }
  }

  /** Report success only once spawn and persistent registration both succeed.
   * The session itself stays alive until the child exits, independently of the task. */
  public start(taskId: string, request: TerminalRequest): Promise<JobReceipt> {
    const mode: SandboxMode = request.escalated ? "full-access" : request.profile.mode;
    const networkMode: SandboxNetworkMode = request.escalated ? "full" : resolveEffectiveNetworkMode(request.profile);
    return new Promise((resolve, reject) => {
      const lifetime = withTerminalSession(request, (launch, cwd) =>
        this.runJob(taskId, request.command, cwd, launch, { backend: launch.backend ?? "none", mode, networkMode }, resolve));
      void lifetime.catch(reject);
    });
  }

  private recordSandboxMeta(jobId: string, meta: JobSandboxMeta) {
    this.sandboxMeta.set(jobId, meta);
    if (this.sandboxMeta.size > 200) {
      const oldest = this.sandboxMeta.keys().next().value;
      if (oldest) this.sandboxMeta.delete(oldest);
    }
  }

  private sandboxDenialFor(job: JobRow, tail?: string) {
    if (job.status !== "failed" || job.exitCode === null || job.exitCode === 0) return;
    const meta = this.sandboxMeta.get(job.id);
    if (!meta || meta.backend === "none" || meta.mode === "full-access") return;
    const output = tail ?? this.readLogTail(job.logPath, 16_000);
    const denial = detectSandboxDenial({
      exitCode: job.exitCode, output, backend: meta.backend, mode: meta.mode, networkMode: meta.networkMode
    });
    if (!denial.denied) return;
    return { denial, backend: meta.backend };
  }

  private async runJob(
    taskId: string, command: string, workspacePath: string, launch: TerminalLaunch,
    sandboxMeta: JobSandboxMeta, started: (receipt: JobReceipt) => void
  ) {
    const jobId = `job_${randomUUID().slice(0, 8)}`;
    const jobsLogDir = path.join(daemonConfig.logsDir, "jobs");
    const logPath = path.join(jobsLogDir, `${jobId}.log`);
    fs.mkdirSync(jobsLogDir, { recursive: true });
    const logFd = fs.openSync(logPath, "ax", 0o600);
    let registered = false;
    let active = false;
    try {
      let child: ChildProcess;
      try {
        daemonDb.createJob({ id: jobId, taskId, workspacePath, command, pid: null, logPath });
        this.recordSandboxMeta(jobId, sandboxMeta);
        registered = true;
        child = spawn(launch.file, launch.args, {
          cwd: workspacePath, env: launch.env, detached: true,
          stdio: terminalStdio(launch, logFd)
        });
      } finally { fs.closeSync(logFd); }

      const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        let registrationError: unknown;
        child.on("error", error => {
          if (!child.pid) reject(error);
          else this.logError(logPath, error); // a failed signal does not prove exit
        });
        child.once("exit", (code, signal) => {
          if (registrationError) reject(registrationError);
          else resolve({ code, signal });
        });
        child.once("spawn", () => {
          try {
            if (!child.pid) throw new Error("后台作业未取得进程标识");
            daemonDb.attachJobPid(jobId, child.pid);
          } catch (error) {
            registrationError = error;
            signalChild(child, "SIGKILL");
            return;
          }
          active = true;
          this.children.set(jobId, child);
          this.notifyActivity(1, { type: "job.started", taskId, jobId, command });
          child.unref();
          started({ jobId, pid: child.pid, logPath });
        });
      });
      const requested = this.killRequested.has(jobId);
      const status = code === 0 ? "completed" : requested && signal ? "killed" : "failed";
      this.finishJob(jobId, taskId, status, code ?? (signal ? -1 : null));
    } catch (error) {
      if (!registered) fs.rmSync(logPath, { force: true });
      else {
        this.logError(logPath, error);
        if (!active) daemonDb.updateJob(jobId, "failed", null);
      }
      throw error;
    } finally {
      this.children.delete(jobId);
      this.killRequested.delete(jobId);
      clearTimeout(this.killTimers.get(jobId));
      this.killTimers.delete(jobId);
    }
  }

  private logError(logPath: string, error: unknown) {
    try { fs.appendFileSync(logPath, `\n[JobError] ${String(error)}\n`); } catch { /* best effort */ }
  }

  private notifyActivity(delta: 1 | -1, event: Record<string, unknown>) {
    try { this.onActivityChange(delta); } catch (error) { console.warn("[Jobs] 更新活动状态失败", error); }
    try { this.broadcast(event); } catch (error) { console.warn("[Jobs] 广播失败", error); }
  }

  private finishJob(jobId: string, taskId: string, status: "completed" | "failed" | "killed" | "exited" | "interrupted", exitCode: number | null) {
    try {
      daemonDb.updateJob(jobId, status, exitCode);
      this.onSettled?.(taskId, jobId);
    }
    finally { this.notifyActivity(-1, { type: "job.finished", taskId, jobId, status, exitCode }); }
  }

  public nativeLaunchReady(job: JobRow) {
    const child = this.children.get(job.id);
    if (job.status !== "running" || !child?.pid || child.pid !== job.pid || this.killRequested.has(job.id) ||
        child.exitCode !== null || child.signalCode !== null) return false;
    try { return nativeLaunchObserved(child.pid, this.readLogTail(job.logPath, 64_000), job.workspacePath); }
    catch { return false; }
  }

  public status(taskId?: string, jobId?: string) {
    if (jobId) {
      const job = daemonDb.getJob(jobId);
      if (!job || (taskId && job.taskId !== taskId)) return { error: `job 不存在: ${jobId}` };
      const rawTail = this.readLogTail(job.logPath, 2000);
      const detected = this.sandboxDenialFor(job, rawTail);
      if (!detected) return { ...job, logTail: rawTail };
      const { denial, backend } = detected;
      return {
        ...job,
        logTail: rawTail + `\n[SandboxDenied:${denial.category}] ${denial.reason}。${denial.hint}`,
        sandboxDenied: true,
        denialCategory: denial.category,
        sandboxBackend: backend,
        sandboxHint: denial.hint
      };
    }
    return { jobs: daemonDb.listJobs(taskId) };
  }

  public output(jobId: string, offset = 0, maxBytes = 8000, taskId?: string) {
    const job = daemonDb.getJob(jobId);
    if (!job || taskId !== undefined && job.taskId !== taskId) return { error: `job 不存在: ${jobId}` };
    if (!fs.existsSync(job.logPath)) return { content: "", nextOffset: 0, size: 0, status: job.status };
    const size = fs.statSync(job.logPath).size;
    const start = Number.isFinite(offset) ? Math.min(Math.max(Math.trunc(offset), 0), size) : 0;
    const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.min(Math.trunc(maxBytes), 64_000)) : 8_000;
    const length = Math.min(limit, size - start);
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(job.logPath, "r");
    try {
      fs.readSync(fd, buf, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }
    const detected = this.sandboxDenialFor(job);
    return {
      content: buf.toString("utf8"),
      nextOffset: start + length,
      size,
      status: job.status,
      exitCode: job.exitCode,
      ...(detected && {
        sandboxDenied: true,
        denialCategory: detected.denial.category,
        sandboxBackend: detected.backend,
        sandboxHint: detected.denial.hint
      })
    };
  }

  public kill(jobId: string, taskId?: string) {
    const job = daemonDb.getJob(jobId);
    if (!job || taskId !== undefined && job.taskId !== taskId) return { error: `job 不存在: ${jobId}` };
    if (job.status !== "running" && job.status !== "terminating") return { status: job.status, message: "job 已结束，无需终止" };
    const child = this.children.get(jobId);
    if (!child || !child.pid || child.pid !== job.pid) {
      return { error: "引擎重启后无法验证原进程身份，未向该进程发送信号" };
    }
    if (this.killRequested.has(jobId)) return { status: "terminating", jobId };
    if (!signalChild(child, "SIGTERM")) return { error: "未能向后台作业发送停止信号" };
    this.killRequested.add(jobId);
    daemonDb.updateJob(jobId, "terminating", null);
    this.killTimers.set(jobId, setTimeout(() => {
      if (this.children.get(jobId) === child) signalChild(child, "SIGKILL");
    }, KILL_GRACE_MS).unref());
    return { status: "terminating", jobId };
  }

  private readLogTail(logPath: string, maxBytes: number): string {
    if (!fs.existsSync(logPath)) return "";
    const size = fs.statSync(logPath).size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(logPath, "r");
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  }

  public createTools(workspaceRoot: string, taskId: string) {
    return {
      "job.status": tool({
        description: "查询后台命令 job 的状态（传 jobId 查单个含日志尾部；不传则列出当前任务的全部 job）",
        parameters: z.object({
          jobId: z.string().optional().describe("要查询的 job ID，留空列出本任务全部 job")
        }),
        execute: async ({ jobId }) => this.status(taskId, jobId)
      }),
      "job.output": tool({
        description: "增量读取后台 job 的输出日志（用上次返回的 nextOffset 继续拉取，避免重复）",
        parameters: z.object({
          jobId: z.string().describe("job ID"),
          offset: z.number().optional().describe("字节偏移量，首次传 0，之后传上次返回的 nextOffset")
        }),
        execute: async ({ jobId, offset }) => this.output(jobId, offset ?? 0, 8000, taskId)
      }),
      "job.kill": tool({
        description: "终止一个仍在运行的后台 job（先 SIGTERM，5 秒后未退出则 SIGKILL）",
        parameters: z.object({
          jobId: z.string().describe("要终止的 job ID")
        }),
        execute: async ({ jobId }) => this.kill(jobId, taskId)
      })
    };
  }
}
