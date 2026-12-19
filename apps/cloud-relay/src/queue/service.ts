import {
  DistributedHostHeartbeatInputSchema,
  DistributedTaskClaimInputSchema,
  DistributedTaskCompleteInputSchema,
  DistributedTaskEnqueueInputSchema,
  DistributedTaskMarkRunningInputSchema,
  DistributedTaskReleaseInputSchema,
  DistributedTaskRenewLeaseInputSchema,
  REMOTE_ERRORS,
  type DistributedTaskClaimResult,
  type DistributedTaskRenewLeaseResult,
  type DistributedTaskStatus,
  type DistributedTaskView
} from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import { randomId, randomToken, sha256 } from "../auth/tokens.js";
import type { RelayDb, RelayQuery } from "../db/index.js";

/**
 * 跨多台开发机的分布式共享任务队列与租约机制（Postgres ACID 闭环）：
 *
 * 核心不变量：
 * 1. **跨宿主互斥认领**：任意多台开发机并发调用 `claim()`，同一任务在同一时刻最多被一台宿主持有；
 *    通过数据库事务内条件 `UPDATE ... WHERE id = $1 AND status = 'queued' RETURNING *` 保证原子性。
 * 2. **租约与单调 Fencing Token**：每次认领生成全新随机 `leaseToken`（库内只存 SHA-256）并递增 `lease_epoch`；
 *    所有 `renewLease` / `markRunning` / `complete` / `release` 均强校验 `(lease_owner_host_id, lease_token_hash)`，
 *    防止网络分区或休眠恢复后的僵尸宿主覆盖新持有者的状态（脑裂隔离）。
 * 3. **自动租约过期与故障转移**：宿主宕机或断网超过 `lease_expires_at` 后，`reapExpiredLeases()` 自动回收租约；
 *    未超 `max_attempts` 时归还 `queued` 由其他健康开发机接管，超过则转入 `dead_letter`。
 * 4. **能力与工作区亲和路由**：支持 `targetHostId` 定向调度、`requiredCapabilities`（如 `os:linux`、`sandbox:bwrap`）
 *    与 `workspaceHint`（仓库名/路径匹配）筛选合适宿主。
 */

interface DistributedTaskRow {
  id: string;
  user_id: string;
  prompt: string;
  workspace_hint: string | null;
  required_capabilities: string;
  target_host_id: string | null;
  priority: number;
  claim_mode: string;
  expert_id: string | null;
  parent_task_id: string | null;
  idempotency_key: string | null;
  status: string;
  lease_owner_host_id: string | null;
  lease_token_hash: string | null;
  lease_epoch: number;
  lease_expires_at: number | null;
  attempt: number;
  max_attempts: number;
  local_task_id: string | null;
  result_summary: string | null;
  error_message: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toTaskView(row: DistributedTaskRow): DistributedTaskView {
  return {
    id: row.id,
    prompt: row.prompt,
    workspaceHint: row.workspace_hint,
    requiredCapabilities: parseStringArray(row.required_capabilities),
    targetHostId: row.target_host_id,
    priority: Number(row.priority),
    claimMode: row.claim_mode === "manual" ? "manual" : "auto",
    expertId: row.expert_id,
    parentTaskId: row.parent_task_id,
    status: row.status as DistributedTaskStatus,
    leaseOwnerHostId: row.lease_owner_host_id,
    leaseEpoch: Number(row.lease_epoch),
    leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
    attempt: Number(row.attempt),
    maxAttempts: Number(row.max_attempts),
    localTaskId: row.local_task_id,
    resultSummary: row.result_summary,
    errorMessage: row.error_message,
    metadata: parseJsonObject(row.metadata_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at)
  };
}

function matchesWorkspaceHint(hint: string | null, hostWorkspaces: readonly string[]): boolean {
  if (!hint || !hint.trim()) return true;
  if (hostWorkspaces.length === 0) return false;
  const target = hint.trim().toLowerCase();
  return hostWorkspaces.some((ws) => {
    const norm = ws.trim().toLowerCase();
    return norm === target || norm.endsWith("/" + target) || norm.endsWith("\\" + target);
  });
}

function matchesCapabilities(required: readonly string[], offered: readonly string[]): boolean {
  if (required.length === 0) return true;
  const set = new Set(offered.map((c) => c.trim().toLowerCase()));
  return required.every((req) => set.has(req.trim().toLowerCase()));
}

export class DistributedQueueService {
  private reapTimer: NodeJS.Timeout | null = null;

  constructor(private db: RelayDb) {}

  /** 启动后台租约回收器（默认每 10s 扫描过期租约） */
  public startReaper(intervalMs = 10_000) {
    if (this.reapTimer) return;
    this.reapTimer = setInterval(() => {
      void this.reapExpiredLeases().catch((err) => {
        console.error("[DistributedQueue] 租约过期回收失败:", err instanceof Error ? err.message : String(err));
      });
    }, intervalMs);
    this.reapTimer.unref();
  }

  public stopReaper() {
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
  }

  /** 宿主上报心跳、并发槽位、沙箱后端与工作区能力 */
  public async heartbeatHost(hostId: string, rawInput: unknown): Promise<{ ok: true; heartbeatAt: number }> {
    const input = DistributedHostHeartbeatInputSchema.parse(rawInput);
    const now = Date.now();
    await this.db.query(
      `UPDATE remote_hosts
       SET sandbox_backend = $1,
           sandbox_confined = $2,
           max_concurrent_tasks = $3,
           active_tasks = $4,
           capabilities_json = $5,
           workspaces_json = $6,
           heartbeat_at = $7,
           last_online_at = $7
       WHERE id = $8`,
      [
        input.sandboxBackend,
        input.sandboxConfined,
        input.maxConcurrentTasks,
        input.activeTasks,
        JSON.stringify(input.capabilities),
        JSON.stringify(input.workspaces),
        now,
        hostId
      ]
    );
    return { ok: true, heartbeatAt: now };
  }

  /** 将已超时的 leased/running 任务回收为 queued（未达重试上限）或 dead_letter */
  public async reapExpiredLeases(now = Date.now(), tx?: RelayQuery): Promise<{ requeued: number; deadLettered: number }> {
    const q = tx ?? this.db;
    const requeued = await q.query<{ id: string }>(
      `UPDATE distributed_tasks
       SET status = 'queued',
           lease_owner_host_id = NULL,
           lease_token_hash = NULL,
           lease_expires_at = NULL,
           local_task_id = NULL,
           updated_at = $1,
           error_message = '上次执行宿主租约超时，已自动释放等待故障转移'
       WHERE status IN ('leased', 'running')
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= $1
         AND attempt < max_attempts
       RETURNING id`,
      [now]
    );
    const deadLettered = await q.query<{ id: string }>(
      `UPDATE distributed_tasks
       SET status = 'dead_letter',
           lease_owner_host_id = NULL,
           lease_token_hash = NULL,
           lease_expires_at = NULL,
           finished_at = $1,
           updated_at = $1,
           error_message = '任务租约多次超时并达到最大重试次数，已转入死信队列'
       WHERE status IN ('leased', 'running')
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= $1
         AND attempt >= max_attempts
       RETURNING id`,
      [now]
    );
    return { requeued: requeued.length, deadLettered: deadLettered.length };
  }

  /** 入队到跨宿主分布式任务队列（支持 idempotencyKey 幂等去重） */
  public async enqueue(
    userId: string,
    rawInput: unknown
  ): Promise<{ task: DistributedTaskView; deduplicated: boolean }> {
    const input = DistributedTaskEnqueueInputSchema.parse(rawInput);
    if (input.targetHostId) {
      const hosts = await this.db.query<{ id: string }>(
        "SELECT id FROM remote_hosts WHERE id = $1 AND user_id = $2",
        [input.targetHostId, userId]
      );
      if (hosts.length === 0) {
        throw new CloudApiError(REMOTE_ERRORS.HOST_NOT_FOUND, 404, "指定的目标宿主不存在或不属于当前账号");
      }
    }

    if (input.idempotencyKey) {
      const existing = await this.db.query<DistributedTaskRow>(
        "SELECT * FROM distributed_tasks WHERE user_id = $1 AND idempotency_key = $2",
        [userId, input.idempotencyKey]
      );
      if (existing[0]) {
        return { task: toTaskView(existing[0]), deduplicated: true };
      }
    }

    const now = Date.now();
    const id = randomId("dtask");
    const rows = await this.db.query<DistributedTaskRow>(
      `INSERT INTO distributed_tasks
         (id, user_id, prompt, workspace_hint, required_capabilities, target_host_id,
          priority, claim_mode, expert_id, parent_task_id, idempotency_key,
          status, max_attempts, metadata_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'queued', $12, $13, $14, $14)
       RETURNING *`,
      [
        id,
        userId,
        input.prompt.trim(),
        input.workspaceHint?.trim() || null,
        JSON.stringify(input.requiredCapabilities),
        input.targetHostId ?? null,
        input.priority,
        input.claimMode,
        input.expertId ?? null,
        input.parentTaskId ?? null,
        input.idempotencyKey ?? null,
        input.maxAttempts,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now
      ]
    );
    return { task: toTaskView(rows[0]), deduplicated: false };
  }

  /**
   * 宿主原子认领一个分布式任务并获取带 fencing token 的租约。
   * 同一任务并发抢占时，仅单个宿主可通过条件 UPDATE 成功。
   */
  public async claim(
    hostId: string,
    userId: string,
    rawInput: unknown
  ): Promise<DistributedTaskClaimResult> {
    const input = DistributedTaskClaimInputSchema.parse(rawInput ?? {});
    const now = Date.now();
    const expiresAt = now + input.leaseTtlMs;

    // 合并宿主已上报的能力/工作区元数据与本次显式传入值
    const hostRows = await this.db.query<{
      platform: string;
      sandbox_backend: string;
      capabilities_json: string;
      workspaces_json: string;
    }>(
      "SELECT platform, sandbox_backend, capabilities_json, workspaces_json FROM remote_hosts WHERE id = $1 AND user_id = $2",
      [hostId, userId]
    );
    const hostMeta = hostRows[0];
    if (!hostMeta) {
      throw new CloudApiError(REMOTE_ERRORS.HOST_NOT_FOUND, 404, "宿主不存在或凭证无效");
    }

    const offeredCaps = new Set<string>([
      `os:${hostMeta.platform}`,
      ...(hostMeta.sandbox_backend && hostMeta.sandbox_backend !== "none" ? [`sandbox:${hostMeta.sandbox_backend}`] : []),
      ...parseStringArray(hostMeta.capabilities_json),
      ...(input.capabilities ?? [])
    ]);
    const storedWorkspaces = (() => {
      try {
        const parsed = JSON.parse(hostMeta.workspaces_json) as Array<{ name?: string; path?: string; gitRemote?: string }>;
        return Array.isArray(parsed)
          ? parsed.flatMap((w) => [w.name, w.path, w.gitRemote].filter((s): s is string => Boolean(s)))
          : [];
      } catch {
        return [];
      }
    })();
    const offeredWorkspaces = [...new Set([...storedWorkspaces, ...(input.workspaces ?? [])])];

    return this.db.transaction(async (tx) => {
      await this.reapExpiredLeases(now, tx);

      const candidates = input.taskId
        ? await tx.query<DistributedTaskRow>(
            `SELECT * FROM distributed_tasks
             WHERE id = $1 AND user_id = $2 AND status = 'queued'`,
            [input.taskId, userId]
          )
        : await tx.query<DistributedTaskRow>(
            `SELECT * FROM distributed_tasks
             WHERE user_id = $1
               AND status = 'queued'
               AND (target_host_id IS NULL OR target_host_id = $2)
               ${input.onlyAuto ? "AND claim_mode = 'auto'" : ""}
             ORDER BY priority DESC, created_at ASC
             LIMIT 32`,
            [userId, hostId]
          );

      const offeredCapList = [...offeredCaps];
      const matched = candidates.find((row) => {
        if (row.target_host_id && row.target_host_id !== hostId) return false;
        const reqCaps = parseStringArray(row.required_capabilities);
        if (!matchesCapabilities(reqCaps, offeredCapList)) return false;
        if (!matchesWorkspaceHint(row.workspace_hint, offeredWorkspaces)) return false;
        return true;
      });

      if (!matched) {
        return { claimed: false, message: "当前没有匹配本机能力的可认领分布式任务" };
      }

      const leaseToken = randomToken(32);
      const updated = await tx.query<DistributedTaskRow>(
        `UPDATE distributed_tasks
         SET status = 'leased',
             lease_owner_host_id = $1,
             lease_token_hash = $2,
             lease_epoch = lease_epoch + 1,
             lease_expires_at = $3,
             attempt = attempt + 1,
             updated_at = $4
         WHERE id = $5 AND user_id = $6 AND status = 'queued'
         RETURNING *`,
        [hostId, sha256(leaseToken), expiresAt, now, matched.id, userId]
      );

      if (!updated[0]) {
        return { claimed: false, message: "任务已被其他开发机抢先认领" };
      }
      const view = toTaskView(updated[0]);
      return {
        claimed: true,
        task: view,
        leaseToken,
        leaseEpoch: view.leaseEpoch,
        leaseExpiresAt: expiresAt
      };
    });
  }

  /** 续租（带 fencing token 校验；若租约已过期被他人接管或任务被取消则返回 renewed=false） */
  public async renewLease(
    hostId: string,
    taskId: string,
    rawInput: unknown
  ): Promise<DistributedTaskRenewLeaseResult> {
    const input = DistributedTaskRenewLeaseInputSchema.parse(rawInput);
    const now = Date.now();
    const nextExpiresAt = now + input.leaseTtlMs;

    const updated = await this.db.query<{ lease_epoch: number; lease_expires_at: number }>(
      `UPDATE distributed_tasks
       SET lease_expires_at = $1, updated_at = $2
       WHERE id = $3
         AND lease_owner_host_id = $4
         AND lease_token_hash = $5
         AND status IN ('leased', 'running')
         AND (lease_expires_at IS NULL OR lease_expires_at > $2)
       RETURNING lease_epoch, lease_expires_at`,
      [nextExpiresAt, now, taskId, hostId, sha256(input.leaseToken)]
    );

    if (updated[0]) {
      return {
        renewed: true,
        leaseEpoch: Number(updated[0].lease_epoch),
        leaseExpiresAt: Number(updated[0].lease_expires_at)
      };
    }

    const existing = await this.db.query<{ status: string }>(
      "SELECT status FROM distributed_tasks WHERE id = $1",
      [taskId]
    );
    if (!existing[0]) return { renewed: false, reason: "not_found" };
    if (existing[0].status === "cancelled") return { renewed: false, reason: "task_cancelled" };
    if (existing[0].status === "completed" || existing[0].status === "failed" || existing[0].status === "dead_letter") {
      return { renewed: false, reason: "task_finished" };
    }
    return { renewed: false, reason: "lease_lost" };
  }

  /** 宿主确认本地已开跑，将 leased → running 并绑定 localTaskId */
  public async markRunning(hostId: string, taskId: string, rawInput: unknown): Promise<DistributedTaskView> {
    const input = DistributedTaskMarkRunningInputSchema.parse(rawInput);
    const now = Date.now();
    const expiresAt = now + input.leaseTtlMs;
    const rows = await this.db.query<DistributedTaskRow>(
      `UPDATE distributed_tasks
       SET status = 'running',
           local_task_id = $1,
           lease_expires_at = $2,
           started_at = COALESCE(started_at, $3),
           updated_at = $3
       WHERE id = $4
         AND lease_owner_host_id = $5
         AND lease_token_hash = $6
         AND status IN ('leased', 'running')
         AND (lease_expires_at IS NULL OR lease_expires_at > $3)
       RETURNING *`,
      [input.localTaskId, expiresAt, now, taskId, hostId, sha256(input.leaseToken)]
    );
    if (!rows[0]) {
      throw new CloudApiError(REMOTE_ERRORS.LEASE_LOST, 409, "租约已失效或任务已被取消，禁止继续启动");
    }
    return toTaskView(rows[0]);
  }

  /** 宿主回报任务完成/失败（必须持有有效 fencing leaseToken） */
  public async complete(hostId: string, taskId: string, rawInput: unknown): Promise<DistributedTaskView> {
    const input = DistributedTaskCompleteInputSchema.parse(rawInput);
    const now = Date.now();
    const rows = await this.db.query<DistributedTaskRow>(
      `UPDATE distributed_tasks
       SET status = $1,
           result_summary = $2,
           error_message = $3,
           lease_token_hash = NULL,
           lease_expires_at = NULL,
           finished_at = $4,
           updated_at = $4
       WHERE id = $5
         AND lease_owner_host_id = $6
         AND lease_token_hash = $7
         AND status IN ('leased', 'running')
       RETURNING *`,
      [
        input.status,
        input.resultSummary ?? null,
        input.errorMessage ?? null,
        now,
        taskId,
        hostId,
        sha256(input.leaseToken)
      ]
    );
    if (!rows[0]) {
      throw new CloudApiError(REMOTE_ERRORS.LEASE_LOST, 409, "租约已失效，本次完成回报被 fencing 拦截");
    }
    return toTaskView(rows[0]);
  }

  /** 宿主主动释放租约（如优雅停机或无可用工作区），立即可由其他在线开发机接手 */
  public async release(hostId: string, taskId: string, rawInput: unknown): Promise<DistributedTaskView> {
    const input = DistributedTaskReleaseInputSchema.parse(rawInput);
    const now = Date.now();
    const rows = await this.db.query<DistributedTaskRow>(
      `UPDATE distributed_tasks
       SET status = 'queued',
           lease_owner_host_id = NULL,
           lease_token_hash = NULL,
           lease_expires_at = NULL,
           local_task_id = NULL,
           attempt = CASE WHEN $1 THEN GREATEST(0, attempt - 1) ELSE attempt END,
           error_message = $2,
           updated_at = $3
       WHERE id = $4
         AND lease_owner_host_id = $5
         AND lease_token_hash = $6
         AND status IN ('leased', 'running')
       RETURNING *`,
      [
        input.requeueWithoutPenalty,
        input.reason ?? "宿主主动释放租约",
        now,
        taskId,
        hostId,
        sha256(input.leaseToken)
      ]
    );
    if (!rows[0]) {
      throw new CloudApiError(REMOTE_ERRORS.LEASE_LOST, 409, "租约不存在或已失效，无法释放");
    }
    return toTaskView(rows[0]);
  }

  /** 用户取消分布式任务（执行中宿主下次续租会收到 task_cancelled 并立即中止本地执行） */
  public async cancel(userId: string, taskId: string): Promise<{ cancelled: boolean; task?: DistributedTaskView }> {
    const now = Date.now();
    const rows = await this.db.query<DistributedTaskRow>(
      `UPDATE distributed_tasks
       SET status = 'cancelled',
           lease_token_hash = NULL,
           lease_expires_at = NULL,
           finished_at = $1,
           updated_at = $1
       WHERE id = $2 AND user_id = $3 AND status IN ('queued', 'leased', 'running')
       RETURNING *`,
      [now, taskId, userId]
    );
    if (!rows[0]) return { cancelled: false };
    return { cancelled: true, task: toTaskView(rows[0]) };
  }

  public async getForUser(userId: string, taskId: string): Promise<DistributedTaskView> {
    await this.reapExpiredLeases();
    const rows = await this.db.query<DistributedTaskRow>(
      "SELECT * FROM distributed_tasks WHERE id = $1 AND user_id = $2",
      [taskId, userId]
    );
    if (!rows[0]) {
      throw new CloudApiError(REMOTE_ERRORS.DISTRIBUTED_TASK_NOT_FOUND, 404, "分布式任务不存在");
    }
    return toTaskView(rows[0]);
  }

  public async listForUser(
    userId: string,
    opts?: { status?: string; limit?: number }
  ): Promise<DistributedTaskView[]> {
    await this.reapExpiredLeases();
    const limit = Math.max(1, Math.min(opts?.limit ?? 50, 200));
    const clauses = ["user_id = $1"];
    const params: unknown[] = [userId];
    if (opts?.status) {
      params.push(opts.status);
      clauses.push(`status = $${params.length}`);
    }
    params.push(limit);
    const rows = await this.db.query<DistributedTaskRow>(
      `SELECT * FROM distributed_tasks
       WHERE ${clauses.join(" AND ")}
       ORDER BY
         CASE WHEN status IN ('queued', 'leased', 'running') THEN 0 ELSE 1 END ASC,
         priority DESC,
         created_at DESC
       LIMIT $${params.length}`,
      params
    );
    return rows.map(toTaskView);
  }
}
