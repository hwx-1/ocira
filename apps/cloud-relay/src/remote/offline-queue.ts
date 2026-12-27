import {
  canonicalJson,
  AckOfflineCommandInputSchema,
  EnqueueOfflineCommandInputSchema,
  REMOTE_ERRORS,
  type OfflineCommandAction,
  type OfflineCommandStatus,
  type OfflineCommandView,
  type OfflineSealedEnvelope
} from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import { randomId } from "../auth/tokens.js";
import type { RelayDb } from "../db/index.js";

/**
 * 离线远控指令邮箱服务：
 * - 当目标桌面宿主离线（关机 / 休眠 / 断网）时，移动端 / Web 可将任务派发、追问、
 *   审批决议、Bot 审阅与工作树 apply/discard 持久化入云端邮箱；
 * - 支持两种载荷模式：
 *   1) 零知识 E2EE 密文信封（sealedEnvelope，客户端用宿主 pin 公钥非交互式 X25519 封包，中继不可见业务明文）；
 *   2) 结构化云端载荷（payload，供未建配对或云端协同回放展示）。
 * - 宿主恢复上线后主动拉取（或被 RemoteHub 控制帧唤醒）并逐条 ACK，全链路支持 clientCommandId 幂等。
 */

const DEFAULT_OFFLINE_TTL_MS = 24 * 3600_000;
/** 已派发给宿主但超过该时长未 ACK 时，视为宿主再次掉线，自动回退为 pending 重试 */
const DISPATCH_RECLAIM_MS = 60_000;

interface OfflineCommandRow {
  id: string;
  user_id: string;
  host_id: string;
  pairing_id: string | null;
  client_command_id: string | null;
  action_type: string;
  target_task_id: string | null;
  payload_json: string | null;
  sealed_envelope_json: string | null;
  status: string;
  result_json: string | null;
  error_message: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  dispatched_at: number | null;
  completed_at: number | null;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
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

function toView(row: OfflineCommandRow, includeSecrets = true): OfflineCommandView {
  const sealedEnvelope = includeSecrets
    ? (parseJsonObject(row.sealed_envelope_json) as OfflineSealedEnvelope | null)
    : null;
  return {
    id: row.id,
    hostId: row.host_id,
    pairingId: row.pairing_id,
    clientCommandId: row.client_command_id,
    actionType: row.action_type as OfflineCommandAction,
    targetTaskId: row.target_task_id,
    encrypted: Boolean(row.sealed_envelope_json),
    payload: includeSecrets ? parseJsonObject(row.payload_json) : null,
    ...(sealedEnvelope ? { sealedEnvelope } : {}),
    status: row.status as OfflineCommandStatus,
    result: parseJsonObject(row.result_json),
    errorMessage: row.error_message,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: Number(row.expires_at),
    dispatchedAt: row.dispatched_at === null ? null : Number(row.dispatched_at),
    completedAt: row.completed_at === null ? null : Number(row.completed_at)
  };
}

export class OfflineCommandService {
  constructor(private db: RelayDb) {}

  /** 标记已过期指令，并将卡在 dispatched 超时的指令重新置回 pending */
  public async maintenance(now = Date.now()): Promise<{ expired: number; requeued: number }> {
    const expiredRows = await this.db.query<{ id: string }>(
      `UPDATE remote_offline_commands
       SET status = 'expired', updated_at = $1, error_message = COALESCE(error_message, '指令等待桌面宿主上线已超时')
       WHERE status IN ('pending', 'dispatched') AND expires_at <= $1
       RETURNING id`,
      [now]
    );
    const requeuedRows = await this.db.query<{ id: string }>(
      `UPDATE remote_offline_commands
       SET status = 'pending', dispatched_at = NULL, updated_at = $1
       WHERE status = 'dispatched' AND dispatched_at IS NOT NULL AND dispatched_at <= $2 AND expires_at > $1
       RETURNING id`,
      [now, now - DISPATCH_RECLAIM_MS]
    );
    return { expired: expiredRows.length, requeued: requeuedRows.length };
  }

  /** 客户端提交离线指令（支持 clientCommandId 幂等） */
  public async enqueue(userId: string, rawInput: unknown): Promise<{ command: OfflineCommandView; deduplicated: boolean }> {
    const input = EnqueueOfflineCommandInputSchema.parse(rawInput);
    if (!input.payload && !input.sealedEnvelope) {
      throw new CloudApiError(-32602, 400, "离线指令必须提供 payload 或 sealedEnvelope 之一");
    }
    if (input.payload && input.sealedEnvelope) {
      throw new CloudApiError(-32602, 400, "payload 与 sealedEnvelope 只能二选一");
    }

    // 确认目标宿主归属当前账号
    const hosts = await this.db.query<{ id: string }>(
      "SELECT id FROM remote_hosts WHERE id = $1 AND user_id = $2",
      [input.hostId, userId]
    );
    if (hosts.length === 0) {
      throw new CloudApiError(REMOTE_ERRORS.HOST_NOT_FOUND, 404, "目标桌面宿主不存在或不属于当前账号");
    }

    const now = Date.now();
    const id = randomId("offcmd");
    const expiresAt = now + (input.ttlMs ?? DEFAULT_OFFLINE_TTL_MS);
    const rows = await this.db.query<OfflineCommandRow>(
      `INSERT INTO remote_offline_commands
         (id, user_id, host_id, pairing_id, client_command_id, action_type, target_task_id,
          payload_json, sealed_envelope_json, status, created_at, updated_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $10, $11)
       ON CONFLICT (user_id, host_id, client_command_id) WHERE client_command_id IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        id,
        userId,
        input.hostId,
        input.pairingId ?? input.sealedEnvelope?.pairingId ?? null,
        input.clientCommandId ?? null,
        input.actionType,
        input.targetTaskId ?? null,
        input.payload ? JSON.stringify(input.payload) : null,
        input.sealedEnvelope ? JSON.stringify(input.sealedEnvelope) : null,
        now,
        expiresAt
      ]
    );
    if (rows[0]) return { command: toView(rows[0]), deduplicated: false };
    const [original] = await this.db.query<OfflineCommandRow>(
      `SELECT * FROM remote_offline_commands WHERE user_id=$1 AND host_id=$2 AND client_command_id=$3`,
      [userId, input.hostId, input.clientCommandId]
    );
    if (!original || original.action_type !== input.actionType ||
        original.target_task_id !== (input.targetTaskId ?? null) ||
        original.pairing_id !== (input.pairingId ?? input.sealedEnvelope?.pairingId ?? null) ||
        canonicalJson(parseJsonObject(original.payload_json)) !== canonicalJson(input.payload ?? null) ||
        canonicalJson(parseJsonObject(original.sealed_envelope_json)) !== canonicalJson(input.sealedEnvelope ?? null)) {
      throw new CloudApiError(-32602, 409, "同一 clientCommandId 不能用于不同指令");
    }
    return { command: toView(original), deduplicated: true };
  }

  /** 客户端查看账号下的离线指令队列与执行结果 */
  public async listForUser(
    userId: string,
    opts?: { hostId?: string; status?: string; limit?: number }
  ): Promise<OfflineCommandView[]> {
    await this.maintenance();
    const limit = Math.max(1, Math.min(opts?.limit ?? 50, 200));
    const clauses = ["user_id = $1"];
    const params: unknown[] = [userId];
    if (opts?.hostId) {
      params.push(opts.hostId);
      clauses.push(`host_id = $${params.length}`);
    }
    if (opts?.status) {
      params.push(opts.status);
      clauses.push(`status = $${params.length}`);
    }
    params.push(limit);
    const rows = await this.db.query<OfflineCommandRow>(
      `SELECT * FROM remote_offline_commands
       WHERE ${clauses.join(" AND ")}
       ORDER BY created_at DESC LIMIT $${params.length}`,
      params
    );
    return rows.map((row) => toView(row, false));
  }

  /** 客户端在宿主执行前取消挂起的离线指令 */
  public async cancelForUser(userId: string, commandId: string): Promise<{ cancelled: boolean; command?: OfflineCommandView }> {
    const now = Date.now();
    const rows = await this.db.query<OfflineCommandRow>(
      `UPDATE remote_offline_commands
       SET status = 'cancelled', updated_at = $1, completed_at = $1
       WHERE id = $2 AND user_id = $3 AND status = 'pending'
       RETURNING *`,
      [now, commandId, userId]
    );
    if (!rows[0]) {
      return { cancelled: false };
    }
    return { cancelled: true, command: toView(rows[0], false) };
  }

  /**
   * 桌面宿主上线后原子拉取待执行离线指令（按 FIFO 顺序标记为 dispatched）。
   */
  public async pullForHost(hostId: string, limit = 20): Promise<OfflineCommandView[]> {
    const now = Date.now();
    await this.maintenance(now);
    const capped = Math.max(1, Math.min(limit, 50));
    return this.db.transaction(async (tx) => {
      const pending = await tx.query<{ id: string }>(
        `SELECT id FROM remote_offline_commands
         WHERE host_id = $1 AND status = 'pending' AND expires_at > $2
         ORDER BY created_at ASC LIMIT $3`,
        [hostId, now, capped]
      );
      if (pending.length === 0) return [];
      const claimed: OfflineCommandView[] = [];
      for (const item of pending) {
        const updated = await tx.query<OfflineCommandRow>(
          `UPDATE remote_offline_commands
           SET status = 'dispatched', dispatched_at = $1, updated_at = $1
           WHERE id = $2 AND host_id = $3 AND status = 'pending'
           RETURNING *`,
          [now, item.id, hostId]
        );
        if (updated[0]) claimed.push(toView(updated[0], true));
      }
      return claimed;
    });
  }

  /** 桌面宿主回报离线指令执行终态 */
  public async ackFromHost(
    hostId: string,
    commandId: string,
    rawInput: unknown
  ): Promise<OfflineCommandView> {
    const input = AckOfflineCommandInputSchema.parse(rawInput);
    const now = Date.now();
    const rows = await this.db.query<OfflineCommandRow>(
      `UPDATE remote_offline_commands
       SET status = $1,
           result_json = $2,
           error_message = $3,
           updated_at = $4,
           completed_at = $4
       WHERE id = $5 AND host_id = $6 AND status IN ('pending', 'dispatched')
       RETURNING *`,
      [
        input.status,
        input.result ? JSON.stringify(input.result) : null,
        input.errorMessage ?? null,
        now,
        commandId,
        hostId
      ]
    );
    if (!rows[0]) {
      const [old] = await this.db.query<OfflineCommandRow>(
        "SELECT * FROM remote_offline_commands WHERE id=$1 AND host_id=$2", [commandId, hostId]
      );
      if (!old) throw new CloudApiError(REMOTE_ERRORS.OFFLINE_COMMAND_NOT_FOUND, 404, "离线指令不存在");
      if (old.status === input.status && old.error_message === (input.errorMessage ?? null) &&
          canonicalJson(parseJsonObject(old.result_json)) === canonicalJson(input.result ?? null)) {
        return toView(old, false);
      }
      throw new CloudApiError(-32602, 409, "离线指令已有不同终态");
    }
    return toView(rows[0], false);
  }
}
