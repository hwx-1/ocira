import type Database from "better-sqlite3";
import { TASK_SELECT, type TaskRow } from "./records.js";
import type { createTasksRepository } from "./tasks.js";

export function createLeasesRepository(
  db: Database.Database,
  tasks: Pick<ReturnType<typeof createTasksRepository>, "getTask">
) {
  /** 待认领队列：queued 且未被认领，按优先级降序、入队时间升序 */
  function listQueueTasks(limit = 100): TaskRow[] {
    return db
      .prepare(
        `${TASK_SELECT} WHERE status = 'queued' AND claimed_by IS NULL AND archived_at IS NULL ORDER BY priority DESC, created_at ASC LIMIT ?`
      )
      .all(limit) as TaskRow[];
  }

  /**
   * 原子认领下一个可执行任务（单条 UPDATE 的条件即互斥锁，better-sqlite3 同步执行保证无竞态）。
   * 若指定 leaseTtlMs，则为本次认领授予租约与递增 lease_epoch（到期自动可被重新认领）。
   */
  function claimNextTask(
    workerId: string,
    excludeIds: string[],
    onlyAuto: boolean,
    leaseOpts?: { leaseToken?: string; leaseTtlMs?: number }
  ): TaskRow | undefined {
    const placeholders = excludeIds.map(() => "?").join(",");
    const notIn = excludeIds.length > 0 ? `AND id NOT IN (${placeholders})` : "";
    const modeCond = onlyAuto ? "AND claim_mode = 'auto'" : "";
    const now = Date.now();
    const leaseToken = leaseOpts?.leaseToken ?? null;
    const leaseExpiresAt = leaseOpts?.leaseTtlMs ? now + leaseOpts.leaseTtlMs : null;
    const tx = db.transaction((): TaskRow | undefined => {
      // 先回收已过期但尚未开跑的本地认领租约
      db
        .prepare(
          "UPDATE tasks SET claimed_by = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE status = 'queued' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?"
        )
        .run(now, now);
      const next = db
        .prepare(
          `SELECT id FROM tasks WHERE status = 'queued' AND claimed_by IS NULL ${modeCond} ${notIn}
           ORDER BY priority DESC, created_at ASC LIMIT 1`
        )
        .get(...excludeIds) as { id: string } | undefined;
      if (!next) return undefined;
      const changed = db
        .prepare(
          "UPDATE tasks SET claimed_by = ?, lease_token = ?, lease_expires_at = ?, lease_epoch = lease_epoch + 1, updated_at = ? WHERE id = ? AND status = 'queued' AND claimed_by IS NULL"
        )
        .run(workerId, leaseToken, leaseExpiresAt, now, next.id).changes;
      return changed === 1 ? tasks.getTask(next.id) : undefined;
    });
    return tx();
  }

  /** 定向认领指定任务（Web 队列卡片点选认领），条件更新保证原子性 */
  function claimTaskById(
    id: string,
    workerId: string,
    leaseOpts?: { leaseToken?: string; leaseTtlMs?: number }
  ): boolean {
    const now = Date.now();
    const leaseToken = leaseOpts?.leaseToken ?? null;
    const leaseExpiresAt = leaseOpts?.leaseTtlMs ? now + leaseOpts.leaseTtlMs : null;
    return (
      db
        .prepare(
          `UPDATE tasks
           SET claimed_by = ?, lease_token = ?, lease_expires_at = ?, lease_epoch = lease_epoch + 1, updated_at = ?
           WHERE id = ? AND status = 'queued'
             AND (claimed_by IS NULL OR (lease_expires_at IS NOT NULL AND lease_expires_at <= ?))`
        )
        .run(workerId, leaseToken, leaseExpiresAt, now, id, now).changes === 1
    );
  }

  /** 本地租约续租（fencing 校验 leaseToken，防过期认领者误续） */
  function renewTaskLease(id: string, leaseToken: string, leaseTtlMs: number): { renewed: boolean; leaseExpiresAt?: number; leaseEpoch?: number } {
    const now = Date.now();
    const nextExpiresAt = now + leaseTtlMs;
    const changed = db
      .prepare(
        `UPDATE tasks
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND lease_token = ? AND status IN ('queued', 'running')
           AND (lease_expires_at IS NULL OR lease_expires_at > ?)`
      )
      .run(nextExpiresAt, now, id, leaseToken, now).changes;
    if (changed !== 1) return { renewed: false };
    const row = tasks.getTask(id);
    return { renewed: true, leaseExpiresAt: nextExpiresAt, leaseEpoch: row?.leaseEpoch ?? 0 };
  }

  /** 回收所有过期的本地 queued 认领租约，返回被回收的任务列表 */
  function reapExpiredLocalLeases(now = Date.now()): Array<{ id: string; previousWorkerId: string | null; leaseEpoch: number }> {
    const tx = db.transaction(() => {
      const expired = db
        .prepare(
          `SELECT id, claimed_by as previousWorkerId, lease_epoch as leaseEpoch
           FROM tasks
           WHERE status = 'queued' AND claimed_by IS NOT NULL
             AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`
        )
        .all(now) as Array<{ id: string; previousWorkerId: string | null; leaseEpoch: number }>;
      if (expired.length === 0) return [];
      db
        .prepare(
          `UPDATE tasks
           SET claimed_by = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE status = 'queued' AND claimed_by IS NOT NULL
             AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`
        )
        .run(now, now);
      return expired;
    });
    return tx();
  }

  /** 释放认领回队列（仅限尚未开跑的 queued 任务） */
  function releaseClaim(id: string): boolean {
    return db
      .prepare(
        "UPDATE tasks SET claimed_by = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND status = 'queued' AND claimed_by IS NOT NULL"
      )
      .run(Date.now(), id).changes === 1;
  }

  return {
    listQueueTasks, claimNextTask, claimTaskById, renewTaskLease, reapExpiredLocalLeases, releaseClaim
  };
}
