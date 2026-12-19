import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";
import { daemonConfig } from "../config.js";
import { engineSettings } from "../system/settings.js";
import { daemonDb, type JobRow } from "../db/sqlite.js";
import { terminalIsolation } from "./terminal-isolation.js";
import { prepareTerminalLaunch } from "./terminal-launch.js";

/**
 * 后台长命令 Job 系统：
 * - detached 启动（独立进程组），不受前台 60s 超时限制，daemon 的 WS 断开也不影响执行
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

  constructor(
    private broadcast: Broadcaster,
    private onActivityChange: ActivityHook = () => {}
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

  public start(workspaceRoot: string, taskId: string, command: string, extraRoots: string[] = [], requireConfinement = false): { jobId: string; pid: number | null; logPath: string } {
    const { sandbox } = engineSettings.get();
    const isolation = terminalIsolation(sandbox);
    const launch = prepareTerminalLaunch(isolation, sandbox, workspaceRoot, extraRoots, command, requireConfinement);
    const jobId = `job_${randomUUID().slice(0, 8)}`;
    const jobsLogDir = path.join(daemonConfig.logsDir, "jobs");
    const logPath = path.join(jobsLogDir, `${jobId}.log`);
    let child: ChildProcess;
    try {
      fs.mkdirSync(jobsLogDir, { recursive: true });
      const logFd = fs.openSync(logPath, "ax", 0o600);
      try {
        const stdio = typeof launch.extraFd === "number"
          ? (["ignore", logFd, logFd, launch.extraFd] as const)
          : (["ignore", logFd, logFd] as const);
        child = spawn(launch.file, launch.args, {
          cwd: workspaceRoot,
          env: launch.env,
          detached: true,
          stdio: [...stdio]
        });
      } finally { fs.closeSync(logFd); }
    } catch (error) {
      launch.cleanup();
      throw error;
    }

    daemonDb.createJob({ id: jobId, taskId, workspacePath: workspaceRoot, command, pid: child.pid ?? null, logPath });
    this.children.set(jobId, child);
    this.onActivityChange(1);
    this.broadcast({ type: "job.started", taskId, jobId, command });

    let settled = false;
    const settle = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (settled) return;
      settled = true;
      launch.cleanup();
      this.children.delete(jobId);
      const timer = this.killTimers.get(jobId);
      if (timer) clearTimeout(timer);
      this.killTimers.delete(jobId);
      const requested = this.killRequested.delete(jobId);
      if (error) {
        try { fs.appendFileSync(logPath, `\n[JobError] ${String(error)}\n`); } catch { /* reporting must still finish */ }
      }
      // A job can finish successfully between the stop request and signal delivery.
      const status = !error && code === 0 ? "completed" :
        !error && requested && signal ? "killed" : "failed";
      this.finishJob(jobId, taskId, status, code ?? (signal ? -1 : null));
    };
    child.once("exit", (code, signal) => settle(code, signal));
    child.on("error", error => {
      // ChildProcess also emits error when a kill fails; that is not an exit.
      if (child.pid === undefined) settle(null, null, error);
      else {
        try { fs.appendFileSync(logPath, `\n[JobError] ${String(error)}\n`); } catch { /* process is still live */ }
      }
    });

    // 脱离父进程事件循环：daemon 退出不等待该 job
    child.unref();
    return { jobId, pid: child.pid ?? null, logPath };
  }

  private finishJob(jobId: string, taskId: string, status: "completed" | "failed" | "killed" | "exited" | "interrupted", exitCode: number | null) {
    daemonDb.updateJob(jobId, status, exitCode);
    this.onActivityChange(-1);
    this.broadcast({ type: "job.finished", taskId, jobId, status, exitCode });
  }

  public status(taskId?: string, jobId?: string) {
    if (jobId) {
      const job = daemonDb.getJob(jobId);
      return job && (!taskId || job.taskId === taskId) ? { ...job, logTail: this.readLogTail(job.logPath, 2000) } : { error: `job 不存在: ${jobId}` };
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
    return { content: buf.toString("utf8"), nextOffset: start + length, size, status: job.status, exitCode: job.exitCode };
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
    const signalChild = (signal: NodeJS.Signals) => {
      if (this.children.get(jobId) !== child || child.exitCode !== null || child.signalCode !== null) return false;
      if (process.platform !== "win32") {
        try { process.kill(-child.pid!, signal); return true; } catch { /* try the owned child handle */ }
      }
      try { return child.kill(signal); } catch { return false; }
    };
    if (!signalChild("SIGTERM")) return { error: "未能向后台作业发送停止信号" };
    this.killRequested.add(jobId);
    daemonDb.updateJob(jobId, "terminating", null);
    this.killTimers.set(jobId, setTimeout(() => { signalChild("SIGKILL"); }, KILL_GRACE_MS).unref());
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