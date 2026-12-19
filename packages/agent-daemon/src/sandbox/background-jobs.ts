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
import { buildChildEnv } from "./pty-runner.js";
import { isLinuxSandboxAvailable } from "./linux-sandbox.js";
import { wrapCommandInOsSandbox } from "./os-sandbox.js";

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
  /** 本进程启动、可监听 exit 的 job */
  private children = new Map<string, ChildProcess>();
  /** 上一进程遗留、只能靠 pid 探活的 job */
  private orphans = new Map<string, JobRow>();
  private orphanTimer: NodeJS.Timeout | null = null;
  private killRequested = new Set<string>();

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
    }
  }

  private pollOrphans() {
    for (const [jobId, job] of this.orphans) {
      if (job.pid && !pidAlive(job.pid)) {
        this.orphans.delete(jobId);
        // 无法取回退出码：有 kill 意图的记 killed，其余记 exited（日志文件中有完整输出可供判断）
        const wasTerminating = daemonDb.getJob(jobId)?.status === "terminating";
        this.finishJob(jobId, job.taskId, wasTerminating ? "killed" : "exited", null);
      }
    }
    if (this.orphans.size === 0 && this.orphanTimer) {
      clearInterval(this.orphanTimer);
      this.orphanTimer = null;
    }
  }

  public start(workspaceRoot: string, taskId: string, command: string, extraRoots: string[] = [], requireLinuxSandbox = false): { jobId: string; pid: number | null; logPath: string } {
    const settings = engineSettings.get();
    const { sandbox, approval } = settings;
    const linuxPreset = process.platform === "linux" && sandbox.mode === "workspace-write" && approval.policy === "workspace-auto";
    if ((requireLinuxSandbox || linuxPreset) && (!linuxPreset || !isLinuxSandboxAvailable(sandbox.allowNetwork))) {
      throw new Error("Linux 后台作业缺少当前档位所需的系统隔离");
    }
    const shell = os.platform() === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/zsh";
    const shellArgs = os.platform() === "win32" ? ["-Command", command] : ["-lc", command];
    const sandboxed = wrapCommandInOsSandbox({
      command,
      shell,
      shellArgs,
      workspaceRoot,
      extraRoots,
      settings,
      protectedRoots: [daemonConfig.homeDir, daemonConfig.dbPath]
    });
    if ((requireLinuxSandbox || linuxPreset) && !sandboxed) {
      throw new Error("后台作业缺少当前档位所需的系统隔离");
    }
    const jobId = `job_${randomUUID().slice(0, 8)}`;
    const jobsLogDir = path.join(daemonConfig.logsDir, "jobs");
    const logPath = path.join(jobsLogDir, `${jobId}.log`);
    let child: ChildProcess;
    try {
      fs.mkdirSync(jobsLogDir, { recursive: true });
      const logFd = fs.openSync(logPath, "ax", 0o600);
      try {
        const stdio = typeof sandboxed?.extraFd === "number"
          ? (["ignore", logFd, logFd, sandboxed.extraFd] as const)
          : (["ignore", logFd, logFd] as const);
        child = spawn(sandboxed ? sandboxed.file : shell, sandboxed ? sandboxed.args : shellArgs, {
          cwd: workspaceRoot,
          env: sandboxed?.envOverride ?? buildChildEnv(),
          detached: true,
          stdio: [...stdio]
        });
      } finally { fs.closeSync(logFd); }
    } catch (error) {
      sandboxed?.cleanup();
      throw error;
    }

    daemonDb.createJob({ id: jobId, taskId, workspacePath: workspaceRoot, command, pid: child.pid ?? null, logPath });
    this.children.set(jobId, child);
    this.onActivityChange(1);
    this.broadcast({ type: "job.started", taskId, jobId, command });

    child.on("exit", (code, signal) => {
      sandboxed?.cleanup();
      this.children.delete(jobId);
      // kill 意图已落库（terminating），跨实例/重启场景也能正确判定 killed
      const dbStatus = daemonDb.getJob(jobId)?.status;
      const status = this.killRequested.has(jobId) || dbStatus === "terminating" ? "killed" : code === 0 ? "completed" : "failed";
      this.killRequested.delete(jobId);
      this.finishJob(jobId, taskId, status, code ?? (signal ? -1 : null));
    });
    child.on("error", (err) => {
      sandboxed?.cleanup();
      this.children.delete(jobId);
      fs.appendFileSync(logPath, `\n[JobError] ${String(err)}\n`);
      this.finishJob(jobId, taskId, "failed", null);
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
      return job ? { ...job, logTail: this.readLogTail(job.logPath, 2000) } : { error: `job 不存在: ${jobId}` };
    }
    return { jobs: daemonDb.listJobs(taskId) };
  }

  public output(jobId: string, offset = 0, maxBytes = 8000) {
    const job = daemonDb.getJob(jobId);
    if (!job) return { error: `job 不存在: ${jobId}` };
    if (!fs.existsSync(job.logPath)) return { content: "", nextOffset: 0, size: 0, status: job.status };
    const size = fs.statSync(job.logPath).size;
    const start = Math.min(Math.max(offset, 0), size);
    const length = Math.min(maxBytes, size - start);
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(job.logPath, "r");
    try {
      fs.readSync(fd, buf, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }
    return { content: buf.toString("utf8"), nextOffset: start + length, size, status: job.status, exitCode: job.exitCode };
  }

  public kill(jobId: string) {
    const job = daemonDb.getJob(jobId);
    if (!job) return { error: `job 不存在: ${jobId}` };
    if (job.status !== "running" && job.status !== "terminating") return { status: job.status, message: "job 已结束，无需终止" };
    if (!job.pid) return { error: "job 缺少 pid，无法终止" };

    this.killRequested.add(jobId);
    // kill 意图立即落库：持有 exit 监听的实例（可能是重启前/另一实例）据此判定 killed
    daemonDb.updateJob(jobId, "terminating", null);
    // detached 启动 ⇒ 独立进程组，负 pid 组杀避免留下孤儿子进程
    const target = os.platform() === "win32" ? job.pid : -job.pid;
    try {
      process.kill(target, "SIGTERM");
    } catch {
      try { process.kill(job.pid, "SIGTERM"); } catch { /* 已退出 */ }
    }
    // 宽限期后仍存活则强杀
    setTimeout(() => {
      const current = daemonDb.getJob(jobId);
      if (current?.status === "terminating" && job.pid && current.pid === job.pid && pidAlive(job.pid)) {
        try { process.kill(target, "SIGKILL"); } catch { /* ignore */ }
      }
    }, KILL_GRACE_MS).unref();

    // 孤儿 job（上一进程启动）没有 exit 监听，主动轮询确认
    if (this.orphans.has(jobId)) {
      const check = setInterval(() => {
        if (job.pid && !pidAlive(job.pid)) {
          clearInterval(check);
          this.orphans.delete(jobId);
          this.killRequested.delete(jobId);
          this.finishJob(jobId, job.taskId, "killed", null);
        }
      }, 500);
      check.unref();
    }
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
        execute: async ({ jobId, offset }) => this.output(jobId, offset ?? 0)
      }),
      "job.kill": tool({
        description: "终止一个仍在运行的后台 job（先 SIGTERM，5 秒后未退出则 SIGKILL）",
        parameters: z.object({
          jobId: z.string().describe("要终止的 job ID")
        }),
        execute: async ({ jobId }) => this.kill(jobId)
      })
    };
  }
}