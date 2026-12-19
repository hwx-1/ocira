import os from "node:os";
import path from "node:path";
import type {
  DistributedTaskClaimResult,
  DistributedTaskRenewLeaseResult,
  DistributedTaskView
} from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { getSandboxCapabilities } from "../sandbox/os-sandbox.js";
import { engineSettings } from "./settings.js";

/**
 * 跨多台开发机的分布式任务队列客户端与租约守护进程（运行在 agent-daemon 内）：
 * - 向 cloud-relay 周期上报宿主心跳（并发槽位、OS 沙箱能力、已注册项目工作区）；
 * - 空闲槽位时从云端分布式队列原子认领匹配本机能力的任务，获得 `(leaseToken, leaseEpoch)`；
 * - 为每个运行中的分布式任务维持租约续租定时器（ttl / 3）；
 * - **脑裂防护（Fencing）**：一旦续租返回 `renewed: false`（例如本机休眠/断网导致租约过期并被另一台开发机接管，
 *   或用户在移动端取消任务），立即中止本地任务执行；
 * - 任务结束自动回报完成/失败，进程退出时主动释放尚未开跑的租约实现零等待故障转移。
 */

export interface DistributedHostCredentials {
  cloudUrl: string;
  hostId: string;
  hostToken: string;
}

export interface DistributedQueueCallbacks {
  getCredentials: () => Promise<DistributedHostCredentials | null>;
  getAvailableSlots: () => number;
  getActiveTaskCount: () => number;
  startLocalTask: (params: {
    distributedTaskId: string;
    prompt: string;
    workspacePath: string;
    expertId?: string;
    priority: number;
    onFinished: (outcome: { status: "completed" | "failed" | "cancelled"; summary?: string; error?: string }) => void;
  }) => { localTaskId: string; abort: () => void };
  fetchImpl?: typeof fetch;
}

interface ActiveLeaseEntry {
  distributedTaskId: string;
  localTaskId: string;
  leaseToken: string;
  leaseEpoch: number;
  leaseExpiresAt: number;
  renewTimer: NodeJS.Timeout;
  abortLocal: () => void;
  finished: boolean;
}

export class DistributedQueueWorker {
  private callbacks: DistributedQueueCallbacks | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private activeLeases = new Map<string, ActiveLeaseEntry>();
  private pumping = false;
  private lastHeartbeatAt: number | null = null;
  private lastError: string | null = null;
  private running = false;

  public bind(callbacks: DistributedQueueCallbacks) {
    this.callbacks = callbacks;
    if (engineSettings.get().execution.distributedQueueEnabled) {
      this.start();
    }
    engineSettings.onChange((next) => {
      if (next.execution.distributedQueueEnabled) this.start();
      else this.stop();
    });
  }

  public start() {
    if (this.running || !this.callbacks) return;
    this.running = true;
    void this.sendHeartbeat().then(() => this.pump());
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeat();
    }, 20_000);
    this.heartbeatTimer.unref();
    this.pollTimer = setInterval(() => {
      void this.pump();
    }, 8_000);
    this.pollTimer.unref();
  }

  public stop() {
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** 收到云中继唤醒帧或本地任务释放槽位时立刻触发一次认领 */
  public wake() {
    if (!this.running) return;
    void this.pump();
  }

  public status() {
    return {
      enabled: engineSettings.get().execution.distributedQueueEnabled,
      running: this.running,
      activeLeases: [...this.activeLeases.values()].map((l) => ({
        distributedTaskId: l.distributedTaskId,
        localTaskId: l.localTaskId,
        leaseEpoch: l.leaseEpoch,
        leaseExpiresAt: l.leaseExpiresAt
      })),
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastError: this.lastError
    };
  }

  private get fetchFn(): typeof fetch {
    return this.callbacks?.fetchImpl ?? fetch;
  }

  private async hostRequest<T>(
    creds: DistributedHostCredentials,
    method: "GET" | "POST" | "DELETE",
    urlPath: string,
    body?: unknown
  ): Promise<T> {
    const res = await this.fetchFn(`${creds.cloudUrl.replace(/\/$/, "")}${urlPath}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "x-host-token": creds.hostToken
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(12_000)
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      const errObj = json.error as { message?: string } | undefined;
      throw new Error(errObj?.message || `HTTP ${res.status}`);
    }
    return json as T;
  }

  private collectHostWorkspaces(): Array<{ name: string; path: string }> {
    return daemonDb.listProjects().map((p) => ({
      name: p.name || path.basename(p.path),
      path: p.path
    }));
  }

  private resolveWorkspaceForTask(workspaceHint: string | null): string | null {
    const projects = this.collectHostWorkspaces();
    if (!workspaceHint || !workspaceHint.trim()) {
      return projects[0]?.path ?? process.cwd();
    }
    const target = workspaceHint.trim().toLowerCase();
    const matched = projects.find((p) => {
      const normPath = p.path.toLowerCase();
      const normName = p.name.toLowerCase();
      return normPath === target || normName === target || normPath.endsWith("/" + target) || normPath.endsWith("\\" + target);
    });
    return matched?.path ?? null;
  }

  public async sendHeartbeat(): Promise<boolean> {
    if (!this.callbacks) return false;
    const creds = await this.callbacks.getCredentials().catch(() => null);
    if (!creds) return false;
    const settings = engineSettings.get();
    const sandboxCaps = getSandboxCapabilities(settings);
    const workspaces = this.collectHostWorkspaces();
    const capabilities = [
      `os:${os.platform()}`,
      `arch:${os.arch()}`,
      ...(sandboxCaps.backend !== "none" ? [`sandbox:${sandboxCaps.backend}`] : []),
      ...(sandboxCaps.confined ? ["sandbox:confined"] : []),
      ...workspaces.map((w) => `repo:${w.name}`)
    ];
    try {
      const res = await this.hostRequest<{ ok: true; heartbeatAt: number }>(creds, "POST", "/v1/queue/host/heartbeat", {
        sandboxBackend: sandboxCaps.backend,
        sandboxConfined: sandboxCaps.confined,
        maxConcurrentTasks: settings.execution.maxConcurrentTasks,
        activeTasks: this.callbacks.getActiveTaskCount(),
        capabilities,
        workspaces
      });
      this.lastHeartbeatAt = res.heartbeatAt;
      this.lastError = null;
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  /** 按空闲槽位从云端分布式队列认领任务 */
  public async pump(): Promise<number> {
    if (!this.callbacks || this.pumping) return 0;
    const settings = engineSettings.get();
    if (!settings.execution.distributedQueueEnabled || !settings.execution.queueAutoDispatch) return 0;

    this.pumping = true;
    let claimedCount = 0;
    try {
      const creds = await this.callbacks.getCredentials().catch(() => null);
      if (!creds) return 0;

      while (this.callbacks.getAvailableSlots() > 0) {
        const claimed = await this.claimOne(creds, { onlyAuto: true });
        if (!claimed.claimed) break;
        claimedCount += 1;
      }
      this.lastError = null;
      return claimedCount;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return claimedCount;
    } finally {
      this.pumping = false;
    }
  }

  public async claimOne(
    creds: DistributedHostCredentials,
    opts?: { taskId?: string; onlyAuto?: boolean }
  ): Promise<DistributedTaskClaimResult> {
    if (!this.callbacks) return { claimed: false, message: "分布式队列未绑定" };
    const settings = engineSettings.get();
    const leaseTtlMs = settings.execution.distributedLeaseTtlMs;
    const workspaces = this.collectHostWorkspaces();
    const sandboxCaps = getSandboxCapabilities(settings);
    const capabilities = [
      `os:${os.platform()}`,
      `arch:${os.arch()}`,
      ...(sandboxCaps.backend !== "none" ? [`sandbox:${sandboxCaps.backend}`] : []),
      ...(sandboxCaps.confined ? ["sandbox:confined"] : []),
      ...workspaces.map((w) => `repo:${w.name}`)
    ];

    const res = await this.hostRequest<DistributedTaskClaimResult>(creds, "POST", "/v1/queue/host/claim", {
      taskId: opts?.taskId,
      onlyAuto: opts?.onlyAuto ?? true,
      leaseTtlMs,
      capabilities,
      workspaces: workspaces.flatMap((w) => [w.name, w.path])
    });

    if (!res.claimed || !res.task || !res.leaseToken) {
      return res;
    }

    const task = res.task;
    const leaseToken = res.leaseToken;
    const workspacePath = this.resolveWorkspaceForTask(task.workspaceHint);
    if (!workspacePath) {
      // 本机无匹配工作区：无惩罚释放回队列，让其他有该仓库的开发机接管
      await this.hostRequest(creds, "POST", `/v1/queue/host/tasks/${encodeURIComponent(task.id)}/release`, {
        leaseToken,
        reason: `当前宿主未注册匹配的工作区: ${task.workspaceHint ?? ""}`,
        requeueWithoutPenalty: true
      }).catch(() => undefined);
      return { claimed: false, message: `本机未匹配工作区 ${task.workspaceHint ?? ""}，已释放回队列` };
    }

    const entryRef: { current: ActiveLeaseEntry | null } = { current: null };

    const { localTaskId, abort } = this.callbacks.startLocalTask({
      distributedTaskId: task.id,
      prompt: task.prompt,
      workspacePath,
      expertId: task.expertId ?? undefined,
      priority: task.priority,
      onFinished: (outcome) => {
        const active = entryRef.current;
        if (!active || active.finished) return;
        active.finished = true;
        clearInterval(active.renewTimer);
        this.activeLeases.delete(task.id);
        if (outcome.status === "cancelled") {
          void this.hostRequest(creds, "POST", `/v1/queue/host/tasks/${encodeURIComponent(task.id)}/release`, {
            leaseToken,
            reason: outcome.error || "本地任务已取消",
            requeueWithoutPenalty: false
          }).catch(() => undefined);
          return;
        }
        void this.hostRequest(creds, "POST", `/v1/queue/host/tasks/${encodeURIComponent(task.id)}/complete`, {
          leaseToken,
          status: outcome.status,
          resultSummary: outcome.summary,
          errorMessage: outcome.error
        }).catch(() => undefined);
      }
    });

    // 确认进入 running 并绑定 localTaskId；若在此间隙失去租约立即中止本地任务
    try {
      await this.hostRequest(creds, "POST", `/v1/queue/host/tasks/${encodeURIComponent(task.id)}/running`, {
        leaseToken,
        localTaskId,
        leaseTtlMs
      });
    } catch {
      abort();
      return { claimed: false, message: "租约在启动前失效，已中止本地执行" };
    }

    const renewIntervalMs = Math.max(2_000, Math.floor(leaseTtlMs / 3));
    const renewTimer = setInterval(() => {
      void this.renewActiveLease(creds, task.id, leaseTtlMs);
    }, renewIntervalMs);
    renewTimer.unref();

    const entry: ActiveLeaseEntry = {
      distributedTaskId: task.id,
      localTaskId,
      leaseToken,
      leaseEpoch: res.leaseEpoch ?? task.leaseEpoch,
      leaseExpiresAt: res.leaseExpiresAt ?? Date.now() + leaseTtlMs,
      renewTimer,
      abortLocal: abort,
      finished: false
    };
    entryRef.current = entry;
    this.activeLeases.set(task.id, entry);
    return res;
  }

  private async renewActiveLease(creds: DistributedHostCredentials, taskId: string, leaseTtlMs: number) {
    const entry = this.activeLeases.get(taskId);
    if (!entry || entry.finished) return;
    try {
      const res = await this.hostRequest<DistributedTaskRenewLeaseResult>(
        creds,
        "POST",
        `/v1/queue/host/tasks/${encodeURIComponent(taskId)}/renew`,
        { leaseToken: entry.leaseToken, leaseTtlMs }
      );
      if (res.renewed) {
        if (res.leaseExpiresAt) entry.leaseExpiresAt = res.leaseExpiresAt;
        if (res.leaseEpoch) entry.leaseEpoch = res.leaseEpoch;
        return;
      }
      // Fencing 触发：租约已被回收、被其他开发机接管或被用户取消 → 立即中止本地执行！
      console.warn(`[DistributedQueue] 任务 ${taskId} 租约失效（${res.reason ?? "lease_lost"}），立即中止本地执行`);
      entry.finished = true;
      clearInterval(entry.renewTimer);
      this.activeLeases.delete(taskId);
      entry.abortLocal();
    } catch (err) {
      // 瞬时网络抖动时不立刻杀任务，等待下一次续租或超过本地记录的 leaseExpiresAt 再自杀防脑裂
      if (Date.now() >= entry.leaseExpiresAt) {
        console.warn(
          `[DistributedQueue] 任务 ${taskId} 连续续租失败且已超租约期限（${String(err)}），触发本地自中止防脑裂`
        );
        entry.finished = true;
        clearInterval(entry.renewTimer);
        this.activeLeases.delete(taskId);
        entry.abortLocal();
      }
    }
  }

  /** 进程优雅关闭时释放全部持有租约，减少其他开发机的故障转移等待时间 */
  public async releaseAllOnShutdown(): Promise<void> {
    this.stop();
    if (!this.callbacks || this.activeLeases.size === 0) return;
    const creds = await this.callbacks.getCredentials().catch(() => null);
    if (!creds) return;
    const entries = [...this.activeLeases.values()];
    this.activeLeases.clear();
    await Promise.allSettled(
      entries.map(async (entry) => {
        entry.finished = true;
        clearInterval(entry.renewTimer);
        entry.abortLocal();
        await this.hostRequest(creds, "POST", `/v1/queue/host/tasks/${encodeURIComponent(entry.distributedTaskId)}/release`, {
          leaseToken: entry.leaseToken,
          reason: "原执行宿主优雅停机，释放租约以立即故障转移",
          requeueWithoutPenalty: false
        });
      })
    );
  }

  // ---------- 面向 RPC 的分布式队列管理接口 ----------

  public async enqueueTask(input: Record<string, unknown>): Promise<{ task: DistributedTaskView; deduplicated: boolean }> {
    const creds = await this.callbacks?.getCredentials();
    if (!creds) throw new Error("尚未登录云账号或未注册宿主，无法使用分布式任务队列");
    return this.hostRequest(creds, "POST", "/v1/queue/tasks", input);
  }

  public async listTasks(opts?: { status?: string; limit?: number }): Promise<DistributedTaskView[]> {
    const creds = await this.callbacks?.getCredentials();
    if (!creds) throw new Error("尚未登录云账号或未注册宿主");
    const qs = new URLSearchParams();
    if (opts?.status) qs.set("status", opts.status);
    if (opts?.limit) qs.set("limit", String(opts.limit));
    const query = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.hostRequest<{ tasks: DistributedTaskView[] }>(creds, "GET", `/v1/queue/tasks${query}`);
    return res.tasks;
  }

  public async cancelTask(taskId: string): Promise<{ cancelled: boolean; task?: DistributedTaskView }> {
    const creds = await this.callbacks?.getCredentials();
    if (!creds) throw new Error("尚未登录云账号或未注册宿主");
    return this.hostRequest(creds, "DELETE", `/v1/queue/tasks/${encodeURIComponent(taskId)}`);
  }

  public async releaseTask(taskId: string, reason?: string): Promise<{ released: boolean; task?: DistributedTaskView }> {
    const entry = this.activeLeases.get(taskId);
    const creds = await this.callbacks?.getCredentials();
    if (!entry || !creds) return { released: false };
    entry.finished = true;
    clearInterval(entry.renewTimer);
    this.activeLeases.delete(taskId);
    entry.abortLocal();
    const res = await this.hostRequest<{ task: DistributedTaskView }>(
      creds,
      "POST",
      `/v1/queue/host/tasks/${encodeURIComponent(taskId)}/release`,
      { leaseToken: entry.leaseToken, reason: reason || "主动释放分布式租约", requeueWithoutPenalty: true }
    );
    return { released: true, task: res.task };
  }
}

export const distributedQueueWorker = new DistributedQueueWorker();
