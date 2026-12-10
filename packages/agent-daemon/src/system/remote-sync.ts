import { createHash } from "node:crypto";
import { TASK_ROW_HASH_LENGTH, canonicalJson, type TaskListSyncResult } from "@myagent/protocol-sdk";

/**
 * 任务列表「快照 + 行增量」：宿主为每个 scope 记住最近若干份快照（snapshotId + 每行哈希），
 * 客户端带 afterSnapshotId 来拉时：
 * - 命中且内容一致 → 只回 { unchanged, snapshotId }（零行传输）；
 * - 命中但有差异 → 回 delta（upserts / removes）；
 * - 未命中或已被淘汰 → 回全量 rows + rowHashes。
 */

export type SyncScope = "active" | "archived";

const MAX_SNAPSHOTS_PER_SCOPE = 16;

export interface RowSnapshot {
  snapshotId: string;
  /** taskId → 行哈希 */
  rowHashes: Map<string, string>;
  /** 行顺序（与 rows 同序），保证 snapshotId 稳定 */
  order: string[];
  createdAt: number;
}

export function hashTaskRow(row: unknown): string {
  return createHash("sha256").update(canonicalJson(row)).digest("base64url").slice(0, TASK_ROW_HASH_LENGTH);
}

function snapshotIdOf(scope: SyncScope, order: string[], rowHashes: Map<string, string>): string {
  const hash = createHash("sha256");
  hash.update(scope);
  hash.update("\0");
  hash.update(String(order.length));
  for (const id of order) {
    hash.update("\0");
    hash.update(id);
    hash.update("=");
    hash.update(rowHashes.get(id) ?? "");
  }
  return hash.digest("base64url").slice(0, TASK_ROW_HASH_LENGTH);
}

export class SnapshotStore {
  private byScope = new Map<SyncScope, RowSnapshot[]>();

  public remember(scope: SyncScope, snapshot: RowSnapshot): void {
    const list = (this.byScope.get(scope) ?? []).filter((item) => item.snapshotId !== snapshot.snapshotId);
    list.unshift(snapshot);
    if (list.length > MAX_SNAPSHOTS_PER_SCOPE) list.length = MAX_SNAPSHOTS_PER_SCOPE;
    this.byScope.set(scope, list);
  }

  public find(scope: SyncScope, snapshotId: string): RowSnapshot | undefined {
    return this.byScope.get(scope)?.find((item) => item.snapshotId === snapshotId);
  }

  public latestId(scope: SyncScope): string | undefined {
    return this.byScope.get(scope)?.[0]?.snapshotId;
  }
}

export interface BuildSyncArgs<T extends { id: string }> {
  scope: SyncScope;
  rows: T[];
  afterSnapshotId?: string;
  store: SnapshotStore;
  now: number;
}

export function buildTaskListSync<T extends { id: string }>(args: BuildSyncArgs<T>): TaskListSyncResult {
  const order = args.rows.map((row) => row.id);
  const rowHashes = new Map<string, string>();
  for (const row of args.rows) rowHashes.set(row.id, hashTaskRow(row));
  const snapshotId = snapshotIdOf(args.scope, order, rowHashes);

  const previous = args.afterSnapshotId ? args.store.find(args.scope, args.afterSnapshotId) : undefined;
  args.store.remember(args.scope, { snapshotId, rowHashes, order, createdAt: args.now });

  if (previous) {
    const unchanged =
      previous.order.length === order.length && order.every((id, index) => previous.order[index] === id && previous.rowHashes.get(id) === rowHashes.get(id));
    if (unchanged) return { snapshotId, unchanged: true, serverTime: args.now };

    const currentIds = new Set(order);
    const upserts = args.rows.filter((row) => previous.rowHashes.get(row.id) !== rowHashes.get(row.id));
    const removes = previous.order.filter((id) => !currentIds.has(id));
    return { snapshotId, delta: { upserts: upserts as never, removes }, order, serverTime: args.now };
  }

  return {
    snapshotId,
    rows: args.rows as never,
    rowHashes: order.map((id) => rowHashes.get(id) ?? ""),
    order,
    serverTime: args.now
  };
}
