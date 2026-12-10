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
  TOO_MANY_ATTEMPTS: -34007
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
  lastOnlineAt: z.number().nullable()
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
  revoked: z.boolean()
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
  hostToken: z.string().min(16).max(256)
});
export type RemoteCreatePairingInput = z.infer<typeof RemoteCreatePairingInputSchema>;

export interface RemoteCreatePairingResult {
  pairingId: string;
  code: string;
  expiresAt: number;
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
}

export interface RemotePairResult {
  pairingId: string;
  code: string;
  expiresAt: number;
  /**
   * 扫码 / 点击即配对的链接。端到端密钥在 # 片段里，浏览器不会把它发给中继，
   * 因此中继全程拿不到明文密钥。
   */
  url: string;
}
