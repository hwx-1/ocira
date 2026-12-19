import { z } from "zod";

/**
 * 跨操作系统沙箱能力、离线远控指令队列、云端回退任务执行与跨宿主分布式租约队列契约。
 */

// ---------- 1. 跨 OS 沙箱能力声明（对标 Codex 三端原生隔离） ----------

export const OsSandboxBackendSchema = z.enum([
  "seatbelt",
  "linux-bwrap",
  "windows-restricted-token",
  "windows-wsl2",
  "none"
]);
export type OsSandboxBackend = z.infer<typeof OsSandboxBackendSchema>;

export const SandboxCapabilitiesSchema = z.object({
  platform: z.string(),
  backend: OsSandboxBackendSchema,
  /** 当前配置下是否实际启用了经探测验证的 OS 内核/系统级沙箱 */
  confined: z.boolean(),
  /** 当前沙箱后端是否提供可核验的网络隔离（allowNetwork=false 或 restricted 代理锁定时） */
  networkIsolation: z.boolean(),
  /** 当前有效网络模式：full / restricted / off */
  networkMode: z.enum(["full", "restricted", "off"]).optional(),
  /** 是否对敏感凭据路径（~/.ssh / ~/.aws 等）启用读阻断保护 */
  readDenyProtected: z.boolean().optional(),
  /** Linux 下是否启用了内核 Seccomp-BPF 系统调用过滤 */
  seccompEnabled: z.boolean().optional(),
  /** 当前沙箱保护的只读子路径（如 .git / .myagent / .ocira） */
  protectedSubpaths: z.array(z.string()),
  /** 探测是否通过；失败时 fail-closed，不宣称隔离 */
  probePassed: z.boolean(),
  /** 人类可读状态说明或降级原因 */
  detail: z.string()
});
export type SandboxCapabilities = z.infer<typeof SandboxCapabilitiesSchema>;

// ---------- 2. 离线远控指令邮箱（桌面宿主离线时持久排队，恢复在线自动投递） ----------

export const OfflineCommandActionSchema = z.enum([
  "task.start",
  "task.enqueue",
  "task.followUp",
  "task.cancel",
  "approval.resolve",
  "task.reviewBotResult",
  "worktree.apply",
  "worktree.discard"
]);
export type OfflineCommandAction = z.infer<typeof OfflineCommandActionSchema>;

export const OfflineCommandStatusSchema = z.enum([
  "pending",
  "dispatched",
  "completed",
  "failed",
  "rejected",
  "cancelled",
  "expired"
]);
export type OfflineCommandStatus = z.infer<typeof OfflineCommandStatusSchema>;

/**
 * 离线零知识密文信封（v2 配对场景）：
 * 客户端用宿主已 pin 的长期 X25519 公钥 + 临时 X25519 密钥做非交互式 ECDH + HKDF-SHA256 + AES-256-GCM 封包，
 * 中继只存密文，只有桌面宿主私钥可解开。
 */
export const OfflineSealedEnvelopeSchema = z.object({
  v: z.literal(1),
  /** 客户端临时 X25519 公钥（规范标准 base64，32 字节） */
  ephemeralPublicKeyB64: z.string().min(40).max(128),
  /** 12 字节 AES-256-GCM IV（base64） */
  ivB64: z.string().min(12).max(64),
  /** AES-256-GCM 密文 + 16 字节 auth tag（base64） */
  ciphertextB64: z.string().min(16).max(512 * 1024),
  /** 关联配对 id（作为 AAD 绑定，防跨配对重放） */
  pairingId: z.string().min(1).max(128)
}).strict();
export type OfflineSealedEnvelope = z.infer<typeof OfflineSealedEnvelopeSchema>;

export const EnqueueOfflineCommandInputSchema = z.object({
  hostId: z.string().min(1).max(128),
  pairingId: z.string().min(1).max(128).optional(),
  /** 客户端幂等键，防止弱网重试造成重复投递 */
  clientCommandId: z.string().min(1).max(128).optional(),
  actionType: OfflineCommandActionSchema,
  targetTaskId: z.string().max(128).optional(),
  /** 明文业务参数（非 E2EE 场景或已选择云端可读模式） */
  payload: z.record(z.string(), z.unknown()).optional(),
  /** E2EE 密文信封（与 payload 二选一；提供时中继不接触业务明文） */
  sealedEnvelope: OfflineSealedEnvelopeSchema.optional(),
  /** 过期时间（毫秒 TTL），默认 24 小时，最长 7 天 */
  ttlMs: z.number().int().min(60_000).max(7 * 24 * 3600_000).optional()
});
export type EnqueueOfflineCommandInput = z.infer<typeof EnqueueOfflineCommandInputSchema>;

export const OfflineCommandViewSchema = z.object({
  id: z.string(),
  hostId: z.string(),
  pairingId: z.string().nullable(),
  clientCommandId: z.string().nullable(),
  actionType: OfflineCommandActionSchema,
  targetTaskId: z.string().nullable(),
  encrypted: z.boolean(),
  payload: z.record(z.string(), z.unknown()).nullable().optional(),
  sealedEnvelope: OfflineSealedEnvelopeSchema.nullable().optional(),
  status: OfflineCommandStatusSchema,
  result: z.record(z.string(), z.unknown()).nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  expiresAt: z.number(),
  dispatchedAt: z.number().nullable(),
  completedAt: z.number().nullable()
});
export type OfflineCommandView = z.infer<typeof OfflineCommandViewSchema>;

export const AckOfflineCommandInputSchema = z.object({
  status: z.enum(["completed", "failed", "rejected"]),
  result: z.record(z.string(), z.unknown()).optional(),
  errorMessage: z.string().max(2000).optional()
});
export type AckOfflineCommandInput = z.infer<typeof AckOfflineCommandInputSchema>;

// ---------- 3. 云端自主回退执行（无桌面宿主在线时的即时任务执行） ----------

export const CloudFallbackTaskInputSchema = z.object({
  prompt: z.string().min(1).max(32_000),
  title: z.string().max(200).optional(),
  model: z.string().max(128).optional(),
  systemPrompt: z.string().max(8000).optional(),
  /** 已有云端任务 ID（用于离线追问继续同一云端任务） */
  taskId: z.string().max(128).optional(),
  /** 当目标宿主在线时仍强制云端执行，或自动回退 */
  mode: z.enum(["cloud-only", "fallback"]).default("fallback")
});
export type CloudFallbackTaskInput = z.infer<typeof CloudFallbackTaskInputSchema>;

export const CloudFallbackTaskResultSchema = z.object({
  taskId: z.string(),
  deviceId: z.string(),
  round: z.number().int().min(1),
  status: z.enum(["running", "completed", "failed"]),
  answer: z.string().optional(),
  model: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number()
});
export type CloudFallbackTaskResult = z.infer<typeof CloudFallbackTaskResultSchema>;

// ---------- 4. 跨宿主分布式共享任务队列与租约机制 ----------

export const DistributedTaskStatusSchema = z.enum([
  "queued",
  "leased",
  "running",
  "completed",
  "failed",
  "cancelled",
  "dead_letter"
]);
export type DistributedTaskStatus = z.infer<typeof DistributedTaskStatusSchema>;

export const DistributedHostHeartbeatInputSchema = z.object({
  sandboxBackend: OsSandboxBackendSchema.default("none"),
  sandboxConfined: z.boolean().default(false),
  maxConcurrentTasks: z.number().int().min(1).max(32).default(3),
  activeTasks: z.number().int().min(0).max(64).default(0),
  /** 宿主具备的能力标签，如 os:darwin / sandbox:seatbelt / repo:my-app */
  capabilities: z.array(z.string().max(128)).max(64).default([]),
  /** 宿主已注册项目名或路径摘要（供跨机按工作区路由） */
  workspaces: z.array(z.object({
    name: z.string().max(128),
    path: z.string().max(512),
    gitRemote: z.string().max(256).optional()
  })).max(64).default([])
});
export type DistributedHostHeartbeatInput = z.infer<typeof DistributedHostHeartbeatInputSchema>;

export const DistributedTaskEnqueueInputSchema = z.object({
  prompt: z.string().min(1).max(32_000),
  workspaceHint: z.string().max(512).optional(),
  requiredCapabilities: z.array(z.string().max(128)).max(32).default([]),
  targetHostId: z.string().max(128).optional(),
  priority: z.number().int().min(0).max(10).default(0),
  claimMode: z.enum(["auto", "manual"]).default("auto"),
  expertId: z.string().max(128).optional(),
  parentTaskId: z.string().max(128).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  metadata: z.record(z.string(), z.unknown()).optional()
});
export type DistributedTaskEnqueueInput = z.infer<typeof DistributedTaskEnqueueInputSchema>;

export const DistributedTaskClaimInputSchema = z.object({
  /** 定向认领指定任务；留空则按优先级认领下一个匹配任务 */
  taskId: z.string().max(128).optional(),
  /** 是否只认领 auto 模式任务（派发泵为 true，人工显式认领为 false） */
  onlyAuto: z.boolean().default(true),
  /** 租约时长（毫秒），默认 30s */
  leaseTtlMs: z.number().int().min(5_000).max(300_000).default(30_000),
  /** 宿主当前能力集合（用于筛选 requiredCapabilities） */
  capabilities: z.array(z.string().max(128)).max(64).optional(),
  /** 宿主已注册工作区列表（用于匹配 workspaceHint） */
  workspaces: z.array(z.string().max(512)).max(64).optional()
});
export type DistributedTaskClaimInput = z.infer<typeof DistributedTaskClaimInputSchema>;

export const DistributedTaskViewSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  workspaceHint: z.string().nullable(),
  requiredCapabilities: z.array(z.string()),
  targetHostId: z.string().nullable(),
  priority: z.number().int(),
  claimMode: z.enum(["auto", "manual"]),
  expertId: z.string().nullable(),
  parentTaskId: z.string().nullable(),
  status: DistributedTaskStatusSchema,
  leaseOwnerHostId: z.string().nullable(),
  leaseEpoch: z.number().int(),
  leaseExpiresAt: z.number().nullable(),
  attempt: z.number().int(),
  maxAttempts: z.number().int(),
  localTaskId: z.string().nullable(),
  resultSummary: z.string().nullable(),
  errorMessage: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable()
});
export type DistributedTaskView = z.infer<typeof DistributedTaskViewSchema>;

export interface DistributedTaskClaimResult {
  claimed: boolean;
  task?: DistributedTaskView;
  /** 租约隔离令牌（fencing token）：后续续租/启动/完成/释放必须原样携带 */
  leaseToken?: string;
  leaseEpoch?: number;
  leaseExpiresAt?: number;
  message?: string;
}

export const DistributedTaskRenewLeaseInputSchema = z.object({
  leaseToken: z.string().min(16).max(256),
  leaseTtlMs: z.number().int().min(5_000).max(300_000).default(30_000)
});
export type DistributedTaskRenewLeaseInput = z.infer<typeof DistributedTaskRenewLeaseInputSchema>;

export interface DistributedTaskRenewLeaseResult {
  renewed: boolean;
  leaseExpiresAt?: number;
  leaseEpoch?: number;
  reason?: "lease_lost" | "task_cancelled" | "task_finished" | "not_found";
}

export const DistributedTaskMarkRunningInputSchema = z.object({
  leaseToken: z.string().min(16).max(256),
  localTaskId: z.string().min(1).max(128),
  leaseTtlMs: z.number().int().min(5_000).max(300_000).default(30_000)
});
export type DistributedTaskMarkRunningInput = z.infer<typeof DistributedTaskMarkRunningInputSchema>;

export const DistributedTaskCompleteInputSchema = z.object({
  leaseToken: z.string().min(16).max(256),
  status: z.enum(["completed", "failed"]),
  resultSummary: z.string().max(16_000).optional(),
  errorMessage: z.string().max(4000).optional()
});
export type DistributedTaskCompleteInput = z.infer<typeof DistributedTaskCompleteInputSchema>;

export const DistributedTaskReleaseInputSchema = z.object({
  leaseToken: z.string().min(16).max(256),
  reason: z.string().max(500).optional(),
  /** 是否视为未开跑释放（回退 attempt 计数，不消耗重试次数） */
  requeueWithoutPenalty: z.boolean().default(true)
});
export type DistributedTaskReleaseInput = z.infer<typeof DistributedTaskReleaseInputSchema>;
