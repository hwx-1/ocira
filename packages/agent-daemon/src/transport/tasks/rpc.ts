import type { RpcRequest, TaskBotReview } from "@myagent/protocol-sdk";
import type { TaskRow } from "../../db/sqlite.js";

/** Identity is supplied by the authenticated transport, never by RPC params. */
export interface TaskRpcContext {
  method: string;
  params: Record<string, unknown>;
  admission?: import("../../db/command-receipts.js").Admission;
  /** Opaque identity for lease cleanup on disconnect. */
  connection: object;
  stdio: boolean;
  remote: boolean;
  mobileReviewRows?(rows: TaskRow[], limit: unknown): Map<string, TaskBotReview>;
  reviewBotResult(): Promise<TaskBotReview>;
  clientOwner(): string | undefined;
  reply(result: unknown): void;
}

export type TaskHandler = (rpc: TaskRpcContext) => void | Promise<void>;
type TaskMethod = Extract<RpcRequest["method"], `${"task" | "approval" | "run" | "worktree" | "queue.distributed"}.${string}`>;
export type TaskRoutes = Partial<Record<TaskMethod, TaskHandler>>;
