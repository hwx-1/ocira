import { z } from "zod";
import type { TaskSummary } from "./rpc.js";

/**
 * 远控同步契约：任务列表「快照 + 行增量」与事件流「续订 + ack」。
 *
 * - 列表：客户端带 afterSnapshotId 请求，宿主命中且内容一致时只回 { unchanged, snapshotId }；
 *   有差异时回 delta（upserts / removes）；快照未命中或被淘汰时回全量 rows + rowHashes。
 * - 事件流：subscribe 返回 streamToken，客户端断线后用 resume { streamToken, lastSeq } 续订，
 *   收到事件后用 ack 推进游标；宿主发现客户端落后太多时发 remote.stream_gap 让客户端补拉。
 */

/** 行哈希长度（base64url 字符数，sha256 前 16 字节） */
export const TASK_ROW_HASH_LENGTH = 22;

export const TaskListSyncParamsSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
  archived: z.boolean().optional(),
  includeBotReview: z.boolean().optional(),
  /** Additional receipt-bearing tasks, separate from the recent-task limit. */
  reviewLimit: z.number().int().min(1).max(30).optional(),
  /** 客户端当前持有的快照 id；不传 = 全量 */
  afterSnapshotId: z.string().min(1).max(128).optional(),
  /** 显式声明支持行增量（不带该标志时 task.list 仍返回旧数组，兼容桌面端 / CLI） */
  acceptRowDelta: z.boolean().optional()
});
export type TaskListSyncParams = z.infer<typeof TaskListSyncParamsSchema>;

export interface TaskListSyncResult {
  snapshotId: string;
  /** 客户端快照与宿主一致：不需要传任何行 */
  unchanged?: true;
  /** 全量行（仅在未命中快照时出现） */
  rows?: TaskSummary[];
  /** 与 rows 同序的行哈希；客户端据此检测漂移 */
  rowHashes?: string[];
  /** 相对客户端快照的增量 */
  delta?: { upserts: TaskSummary[]; removes: string[] };
  /** 宿主当前的行顺序（增量时客户端据此重排，避免顺序漂移） */
  order?: string[];
  serverTime: number;
}

export const RemoteSubscribeParamsSchema = z.object({
  taskId: z.string().max(128).optional(),
  resume: z
    .object({
      streamToken: z.string().min(1).max(256),
      lastSeq: z.number().int().nonnegative()
    })
    .strict()
    .optional(),
  capabilities: z.array(z.string().max(64)).max(32).optional(),
  snapshotByteBudget: z.number().int().positive().max(1024 * 1024).optional()
});
export type RemoteSubscribeParams = z.infer<typeof RemoteSubscribeParamsSchema>;

export interface RemoteSubscribeResult {
  streamToken: string;
  epoch: number;
  resumedFromSeq: number;
  headSeq: number;
  capabilities: string[];
}

export const RemoteAckParamsSchema = z.object({
  streamToken: z.string().min(1).max(256),
  seq: z.number().int().nonnegative(),
  units: z.number().int().nonnegative().optional()
});
export type RemoteAckParams = z.infer<typeof RemoteAckParamsSchema>;

export const RemoteUnsubscribeParamsSchema = z.object({
  streamToken: z.string().min(1).max(256)
});
export type RemoteUnsubscribeParams = z.infer<typeof RemoteUnsubscribeParamsSchema>;

/** 列表行变化提示（只是提示，权威仍是快照行；客户端据此触发一次增量拉取） */
export interface RemoteRowsChangedEvent {
  type: "remote.rows_changed";
  scope: "active" | "archived";
  snapshotId: string;
  changedIds: string[];
  removedIds: string[];
}

/** 事件流缺口：宿主已停止实时推送，客户端需用 task.events { sinceSeq } 补拉 */
export interface RemoteStreamGapEvent {
  type: "remote.stream_gap";
  streamToken: string;
  fromSeq: number;
  toSeq: number;
}

/** 稳定序列化：对象键按字典序递归排序，数组保持顺序 —— 行哈希必须与字段顺序无关 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}
