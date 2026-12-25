import type { CollaboratorLease } from "../conversation-collaborators.js";
import type { CoreTool } from "ai";
import type { ExpertCapability } from "@myagent/protocol-sdk";
import type { ToolLedgerEntry } from "../dependency-handoff.js";

export type EphemeralAgentRole = "lead" | "worker";
export type EphemeralAgentStatus = "idle" | "busy" | "destroyed";
export type BoardTaskStatus = "open" | "claimed" | "running" | "completed" | "failed" | "cancelled";

export interface BoardTaskProgress {
  phase: string;
  summary: string;
  percent?: number;
  timestamp: number;
}

export interface EphemeralAgentRecord {
  id: string;
  collaboratorId: string;
  /** This is a new runtime, even when a previous conversation identity is reacquired. */
  resumed?: boolean;
  name: string;
  role: EphemeralAgentRole;
  parentAgentId: string;
  depth: number;
  systemPrompt: string;
  capabilities: ExpertCapability[];
  systemToolCeiling?: ReadonlySet<string>;
  status: EphemeralAgentStatus;
  currentTaskId?: string;
  createdAt: number;
  destroyedAt?: number;
}

export type EphemeralWorkerResult = { output: string; deliverable?: string; receipts?: readonly ToolLedgerEntry[] };

export interface BoardTaskRecord {
  id: string;
  title: string;
  instruction: string;
  publisherAgentId: string;
  publisherBoardTaskId?: string;
  assigneeAgentId?: string;
  requiredRole?: EphemeralAgentRole;
  dependsOn: string[];
  writePaths?: string[];
  status: BoardTaskStatus;
  claimedByAgentId?: string;
  claimedByName?: string;
  progress: BoardTaskProgress[];
  output?: string;
  deliverable?: string;
  receipts?: readonly ToolLedgerEntry[];
  error?: string;
  createdAt: number;
  completedAt?: number;
}

export interface EphemeralSubagentRunnerInput {
  agent: EphemeralAgentRecord;
  boardTask: BoardTaskRecord;
  upstreamContext: string;
  /** Stable index identical regardless of downstream model window. */
  handoffIndex: string;
  tools: Record<string, CoreTool>;
  abortSignal: AbortSignal;
}

export type SteerReceipt = { requestId: string; text?: string; state: "queued" | "selected" | "delivered" | "dropped" };

export interface EphemeralSwarmOptions {
  workspaceRoot?: string;
  collaborators?: CollaboratorLease;
  round?: number;
  taskId: string;
  broadcast: (event: Record<string, unknown>) => void;
  /** 构建子 Agent 可用的工作区系统工具（不含动态 swarm 工具，swarm 工具由本模块按层级注入） */
  resolveScopedTools: (agent: EphemeralAgentRecord, signal: AbortSignal) => Record<string, CoreTool>;
  /** 实际驱动单个临时子 Agent 执行所认领任务的函数（可由单测注入 mock） */
  runSubagent: (input: EphemeralSubagentRunnerInput) => Promise<string | EphemeralWorkerResult>;
  parentAbortSignal?: AbortSignal;
  allowSteering?: () => boolean;
  maxDepth?: number;
  maxAgents?: number;
  maxConcurrentPerDepth?: number;
}

export const TERMINAL_TASK_STATES = new Set<BoardTaskStatus>(["completed", "failed", "cancelled"]);
export const ALLOWED_SUBAGENT_CAPABILITIES = ["read", "code", "terminal", "git", "browser"] as const;
