import { z } from "zod";

/**
 * 远程操作契约（设置页「连接 → 远程操作」）。
 *
 * 形态（Codex / Qoder 手机版）：
 * - 桌面宿主向中继注册自己（hostToken），生成一次性限时配对码；
 * - 远端客户端用**同一云账号**扫码 / 打开配对链接，兑换出 clientToken，配对即持久绑定；
 * - 两端各自连中继 WebSocket，中继只做按配对 id 的密文转发（端到端 AES-256-GCM，密钥只存在于配对链接的 # 片段里，中继拿不到）；
 * - 宿主把远端帧喂进与本地客户端完全相同的 RPC 分发，事件与审批原样回推。
 */

/** 远程操作错误码（与云端账号 -33xxx / 本地鉴权错误码区间隔离） */
export const REMOTE_ERRORS = {
  HOST_NOT_FOUND: -34001,
  PAIRING_NOT_FOUND: -34002,
  PAIRING_EXPIRED: -34003,
  PAIRING_CLAIMED: -34004,
  PAIRING_REVOKED: -34005,
  INVALID_TOKEN: -34006,
  TOO_MANY_ATTEMPTS: -34007,
  /** 端到端握手失败（格式 / 转录 / pin 不符等） */
  E2EE_HANDSHAKE_FAILED: -34008,
  /** 宿主或客户端不支持对方声明的协议版本 */
  E2EE_VERSION_UNSUPPORTED: -34009,
  /** 客户端协议版本低于宿主要求的最低版本 */
  CLIENT_TOO_OLD: -34010,
  /** 宿主协议版本低于客户端要求的最低版本 */
  SERVER_TOO_OLD: -34011,
  /** 帧 counter 不连续（重放 / 乱序 / 会话错位） */
  E2EE_REPLAY: -34012,
  /** 客户端持有的快照已被淘汰，需要全量重拉 */
  SNAPSHOT_EXPIRED: -34013,
  /** streamToken 无效或不属于本配对 */
  STREAM_TOKEN_INVALID: -34014,
  /** 请求的能力位宿主不支持 */
  CAPABILITY_UNSUPPORTED: -34015,
  /** 离线指令不存在或不属于当前账号 */
  OFFLINE_COMMAND_NOT_FOUND: -34016,
  /** 分布式任务不存在或不属于当前账号 */
  DISTRIBUTED_TASK_NOT_FOUND: -34017,
  /** 分布式任务租约已失效、被抢占或任务已终止（fencing 拦截） */
  LEASE_LOST: -34018
} as const;

export type RemoteErrorCode = (typeof REMOTE_ERRORS)[keyof typeof REMOTE_ERRORS];

// ---------- 中继 REST 契约 ----------

export const RemoteHostSchema = z.object({
  id: z.string(),
  deviceName: z.string(),
  platform: z.string(),
  /** 宿主当前是否连着中继 */
  online: z.boolean(),
  createdAt: z.number(),
  lastOnlineAt: z.number().nullable(),
  /** 分布式队列心跳扩展字段（旧中继可省略） */
  sandboxBackend: z.string().optional(),
  sandboxConfined: z.boolean().optional(),
  maxConcurrentTasks: z.number().int().optional(),
  activeTasks: z.number().int().optional(),
  availableSlots: z.number().int().optional(),
  heartbeatAt: z.number().nullable().optional(),
  capabilities: z.array(z.string()).optional(),
  workspaces: z.array(z.object({
    name: z.string(),
    path: z.string(),
    gitRemote: z.string().optional()
  })).optional()
});
export type RemoteHost = z.infer<typeof RemoteHostSchema>;

export const RemotePairingSchema = z.object({
  id: z.string(),
  hostId: z.string(),
  hostName: z.string(),
  platform: z.string(),
  clientName: z.string(),
  createdAt: z.number(),
  /** 配对码被兑换的时刻；未兑换为 null */
  pairedAt: z.number().nullable(),
  /** 配对码失效时间（已兑换的配对不再受它影响） */
  expiresAt: z.number(),
  revoked: z.boolean(),
  /** 配对时宿主声明的协议版本（缺省 = v1 静态密钥） */
  protocolVersion: z.number().int().min(1).max(64).optional()
});
export type RemotePairing = z.infer<typeof RemotePairingSchema>;

export const RemoteRegisterHostInputSchema = z.object({
  deviceName: z.string().min(1).max(64),
  platform: z.string().min(1).max(32)
});
export type RemoteRegisterHostInput = z.infer<typeof RemoteRegisterHostInputSchema>;

export interface RemoteRegisterHostResult {
  hostId: string;
  /** 宿主接入中继的长期凭证，只在注册时返回一次（中继只存哈希） */
  hostToken: string;
}

export const RemoteCreatePairingInputSchema = z.object({
  hostToken: z.string().min(16).max(256),
  /** v2 配对：宿主长期 X25519 公钥（标准 base64，32 字节），客户端据此 pin */
  hostPublicKeyB64: z.string().max(4096).optional(),
  /** 宿主协议版本（v2 = 2；不传 = v1） */
  protocolVersion: z.number().int().min(1).max(64).optional(),
  /** 宿主能力位 */
  capabilities: z.array(z.string().max(64)).max(32).optional(),
  /** 宿主要求的最低客户端协议版本 */
  minClientProtocolVersion: z.number().int().min(1).max(64).optional()
});
export type RemoteCreatePairingInput = z.infer<typeof RemoteCreatePairingInputSchema>;

export interface RemoteCreatePairingResult {
  pairingId: string;
  code: string;
  expiresAt: number;
  hostPublicKeyB64?: string;
  protocolVersion?: number;
  capabilities?: string[];
  minClientProtocolVersion?: number;
}

export const RemoteClaimPairingInputSchema = z.object({
  code: z.string().min(4).max(32),
  clientName: z.string().min(1).max(64)
});
export type RemoteClaimPairingInput = z.infer<typeof RemoteClaimPairingInputSchema>;

export interface RemoteClaimPairingResult {
  pairingId: string;
  hostId: string;
  hostName: string;
  platform: z.infer<typeof RemoteHostSchema>["platform"];
  /** 客户端接入中继的长期凭证，只在兑换时返回一次 */
  clientToken: string;
  /** 宿主长期公钥（客户端必须校验与配对链接 #pk= 一致） */
  hostPublicKeyB64?: string;
  protocolVersion?: number;
  capabilities?: string[];
  minClientProtocolVersion?: number;
}

// ---------- 引擎 ↔ 桌面端契约（settings 之外的远程操作 RPC） ----------

/** 已配对设备（桌面「连接」分区列表用） */
export interface RemotePairingView {
  id: string;
  clientName: string;
  createdAt: number;
  pairedAt: number | null;
  expiresAt: number;
  revoked: boolean;
  /** 该配对的远端客户端当前是否在线 */
  online: boolean;
  /** 配对使用的协议版本（1 = 静态密钥，2 = 握手式端到端加密） */
  protocol: 1 | 2;
}

export interface RemoteStatus {
  /** 设置页开关 */
  enabled: boolean;
  /** 云账号是否已登录（中继鉴权依赖它） */
  cloudLinked: boolean;
  cloudUrl: string;
  hostId: string | null;
  deviceName: string;
  /** 宿主与中继的连接状态 */
  connected: boolean;
  lastError: string | null;
  pairings: RemotePairingView[];
  /** 宿主协议版本 */
  protocolVersion: number;
  /** 宿主要求的最低客户端协议版本 */
  minClientProtocolVersion: number;
  /** 宿主能力位 */
  capabilities: string[];
  e2ee: {
    /** 宿主长期公钥指纹（用于桌面端展示与核对） */
    hostPublicKeyFingerprint: string | null;
    /** 是否已锁定 v2（锁定后拒绝 v1 帧） */
    latchV2: boolean;
  };
}

export interface RemotePairResult {
  pairingId: string;
  code: string;
  expiresAt: number;
  /**
   * 扫码 / 点击即配对的链接。端到端密钥材料在 # 片段里，浏览器不会把它发给中继，
   * 因此中继全程拿不到：v1 = 静态对称密钥（#k=），v2 = 宿主长期公钥（#pk=）。
   */
  url: string;
  /** 配对链接使用的协议版本 */
  offerVersion: 1 | 2;
  /** v2 配对时回传的宿主长期公钥（标准 base64） */
  hostPublicKeyB64?: string;
}
