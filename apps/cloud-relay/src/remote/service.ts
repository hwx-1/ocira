import {
  REMOTE_ERRORS,
  REMOTE_E2EE_KEY_LENGTH,
  RemoteClaimPairingInputSchema,
  RemoteCreatePairingInputSchema,
  RemoteRegisterHostInputSchema,
  decodeCanonicalBase64,
  type RemoteClaimPairingResult,
  type RemoteCreatePairingResult,
  type RemoteHost,
  type RemotePairing,
  type RemoteRegisterHostResult
} from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import { randomId, randomPairingCode, randomToken, sha256 } from "../auth/tokens.js";
import { relayConfig } from "../config.js";
import type { RelayDb } from "../db/index.js";

/**
 * 远程操作业务层：宿主注册、一次性配对码、客户端兑换、配对列表与撤销。
 *
 * 中继只保存凭证哈希与配对关系；两端之间的业务帧由配对链接 # 片段里的密钥端到端加密，
 * 中继既不解析也不存储明文。
 */

interface HostRow {
  id: string;
  user_id: string;
  device_name: string;
  platform: string;
  created_at: number;
  last_online_at: number | null;
  sandbox_backend?: string | null;
  sandbox_confined?: boolean | null;
  max_concurrent_tasks?: number | null;
  active_tasks?: number | null;
  capabilities_json?: string | null;
  workspaces_json?: string | null;
  heartbeat_at?: number | null;
}

interface PairingRow {
  id: string;
  user_id: string;
  host_id: string;
  client_name: string;
  attempts: number;
  created_at: number;
  expires_at: number;
  paired_at: number | null;
  revoked: boolean;
  host_name: string;
  platform: string;
  host_public_key: string | null;
  protocol_version: number | null;
  capabilities: string | null;
  min_client_protocol_version: number | null;
}

function parseCapabilities(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : undefined;
  } catch {
    return undefined;
  }
}

const HOST_HEARTBEAT_TTL_MS = 60_000;

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function hostView(row: HostRow, wsOnline: boolean): RemoteHost {
  const heartbeatAt = row.heartbeat_at === null || row.heartbeat_at === undefined ? null : Number(row.heartbeat_at);
  const heartbeatFresh = heartbeatAt !== null && Date.now() - heartbeatAt <= HOST_HEARTBEAT_TTL_MS;
  const maxConcurrentTasks = row.max_concurrent_tasks === null || row.max_concurrent_tasks === undefined ? 3 : Number(row.max_concurrent_tasks);
  const activeTasks = row.active_tasks === null || row.active_tasks === undefined ? 0 : Number(row.active_tasks);
  return {
    id: row.id,
    deviceName: row.device_name,
    platform: row.platform,
    online: wsOnline || heartbeatFresh,
    createdAt: Number(row.created_at),
    lastOnlineAt: row.last_online_at === null ? null : Number(row.last_online_at),
    sandboxBackend: row.sandbox_backend ?? "none",
    sandboxConfined: Boolean(row.sandbox_confined),
    maxConcurrentTasks,
    activeTasks,
    availableSlots: Math.max(0, maxConcurrentTasks - activeTasks),
    heartbeatAt,
    capabilities: parseJsonArray<string>(row.capabilities_json),
    workspaces: parseJsonArray<{ name: string; path: string; gitRemote?: string }>(row.workspaces_json)
  };
}

function pairingView(row: PairingRow): RemotePairing {
  return {
    id: row.id,
    hostId: row.host_id,
    hostName: row.host_name,
    platform: row.platform,
    clientName: row.client_name,
    createdAt: Number(row.created_at),
    pairedAt: row.paired_at === null ? null : Number(row.paired_at),
    expiresAt: Number(row.expires_at),
    revoked: Boolean(row.revoked),
    ...(row.protocol_version === null ? {} : { protocolVersion: Number(row.protocol_version) })
  };
}

const PAIRING_SELECT = `
  SELECT p.id, p.user_id, p.host_id, p.client_name, p.attempts, p.created_at, p.expires_at, p.paired_at, p.revoked,
         p.host_public_key, p.protocol_version, p.capabilities, p.min_client_protocol_version,
         h.device_name AS host_name, h.platform AS platform
  FROM remote_pairings p
  JOIN remote_hosts h ON h.id = p.host_id
`;

export interface RemoteSocketAuth {
  pairingId: string;
  hostId: string;
  userId: string;
  role: "host" | "client";
}

export class RemoteService {
  /** 在线宿主连接引用计数（同一宿主可能有多个配对 WS，关闭单条连接不能误标离线） */
  private onlineHostCounts = new Map<string, number>();

  constructor(private db: RelayDb) {}

  public setHostOnline(hostId: string, online: boolean) {
    const prev = this.onlineHostCounts.get(hostId) ?? 0;
    if (online) {
      this.onlineHostCounts.set(hostId, prev + 1);
    } else if (prev <= 1) {
      this.onlineHostCounts.delete(hostId);
    } else {
      this.onlineHostCounts.set(hostId, prev - 1);
    }
  }

  public isHostOnline(hostId: string): boolean {
    return (this.onlineHostCounts.get(hostId) ?? 0) > 0;
  }

  // ---------- 宿主 ----------

  public async registerHost(userId: string, rawInput: unknown): Promise<RemoteRegisterHostResult> {
    const input = RemoteRegisterHostInputSchema.parse(rawInput);
    const hostToken = randomToken(32);
    const hostId = randomId("host");
    const now = Date.now();
    await this.db.query(
      `INSERT INTO remote_hosts (id, user_id, device_name, platform, host_token_hash, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [hostId, userId, input.deviceName, input.platform, sha256(hostToken), now]
    );
    return { hostId, hostToken };
  }

  public async listHosts(userId: string): Promise<RemoteHost[]> {
    const rows = await this.db.query<HostRow>(
      `SELECT id, user_id, device_name, platform, created_at, last_online_at,
              sandbox_backend, sandbox_confined, max_concurrent_tasks, active_tasks,
              capabilities_json, workspaces_json, heartbeat_at
       FROM remote_hosts WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    return rows.map((row) => hostView(row, this.isHostOnline(row.id)));
  }

  public async revokeHost(userId: string, hostId: string): Promise<{ revoked: boolean }> {
    const rows = await this.db.query<{ id: string }>(
      "DELETE FROM remote_hosts WHERE id = $1 AND user_id = $2 RETURNING id",
      [hostId, userId]
    );
    this.onlineHostCounts.delete(hostId);
    return { revoked: rows.length > 0 };
  }

  /** 通过宿主的长期 hostToken 鉴权（用于分布式队列心跳/认领与离线指令拉取，无需绑定单个配对） */
  public async authHostToken(token: string): Promise<{ hostId: string; userId: string; deviceName: string; platform: string } | null> {
    if (!token) return null;
    const rows = await this.db.query<HostRow>(
      `SELECT id, user_id, device_name, platform, created_at, last_online_at
       FROM remote_hosts WHERE host_token_hash = $1`,
      [sha256(token)]
    );
    const host = rows[0];
    if (!host) return null;
    return { hostId: host.id, userId: host.user_id, deviceName: host.device_name, platform: host.platform };
  }

  public async getHostForUser(userId: string, hostId: string): Promise<RemoteHost | null> {
    const rows = await this.db.query<HostRow>(
      `SELECT id, user_id, device_name, platform, created_at, last_online_at,
              sandbox_backend, sandbox_confined, max_concurrent_tasks, active_tasks,
              capabilities_json, workspaces_json, heartbeat_at
       FROM remote_hosts WHERE id = $1 AND user_id = $2`,
      [hostId, userId]
    );
    const row = rows[0];
    return row ? hostView(row, this.isHostOnline(row.id)) : null;
  }

  /** 某宿主名下全部配对 id（宿主被撤销时用于断开中继上的连接） */
  public async pairingIdsOfHost(hostId: string): Promise<string[]> {
    const rows = await this.db.query<{ id: string }>("SELECT id FROM remote_pairings WHERE host_id = $1", [hostId]);
    return rows.map((row) => row.id);
  }

  // ---------- 配对 ----------

  /** 宿主用自己的 hostToken 申请一次性配对码 */
  public async createPairing(userId: string, rawInput: unknown): Promise<RemoteCreatePairingResult> {
    const input = RemoteCreatePairingInputSchema.parse(rawInput);
    const hosts = await this.db.query<HostRow>(
      `SELECT id, user_id, device_name, platform, created_at, last_online_at
       FROM remote_hosts WHERE host_token_hash = $1 AND user_id = $2`,
      [sha256(input.hostToken), userId]
    );
    const host = hosts[0];
    if (!host) throw new CloudApiError(REMOTE_ERRORS.INVALID_TOKEN, 401, "宿主凭证无效或不属于当前账号");

    // v2 配对必须带规范编码的 32 字节长期公钥（客户端据此 pin，中继只透传不解释）
    if (input.hostPublicKeyB64 !== undefined && !decodeCanonicalBase64(input.hostPublicKeyB64, REMOTE_E2EE_KEY_LENGTH)) {
      throw new CloudApiError(-32602, 400, "hostPublicKeyB64 必须是规范编码的 32 字节公钥");
    }
    if ((input.protocolVersion ?? 1) >= 2 && input.hostPublicKeyB64 === undefined) {
      throw new CloudApiError(-32602, 400, "v2 配对必须提供宿主长期公钥");
    }

    const pairingId = randomId("pair");
    const code = randomPairingCode();
    const now = Date.now();
    const expiresAt = now + relayConfig.remotePairingTtlMs;
    await this.db.query(
      `INSERT INTO remote_pairings
         (id, user_id, host_id, client_name, code_hash, created_at, expires_at,
          host_public_key, protocol_version, capabilities, min_client_protocol_version)
       VALUES ($1, $2, $3, '', $4, $5, $6, $7, $8, $9, $10)`,
      [
        pairingId,
        userId,
        host.id,
        sha256(code),
        now,
        expiresAt,
        input.hostPublicKeyB64 ?? null,
        input.protocolVersion ?? null,
        input.capabilities ? JSON.stringify(input.capabilities) : null,
        input.minClientProtocolVersion ?? null
      ]
    );
    return {
      pairingId,
      code,
      expiresAt,
      ...(input.hostPublicKeyB64 ? { hostPublicKeyB64: input.hostPublicKeyB64 } : {}),
      ...(input.protocolVersion ? { protocolVersion: input.protocolVersion } : {}),
      ...(input.capabilities ? { capabilities: input.capabilities } : {}),
      ...(input.minClientProtocolVersion ? { minClientProtocolVersion: input.minClientProtocolVersion } : {})
    };
  }

  /** 客户端用同一账号兑换配对码：成功即建立持久绑定，后续凭 clientToken 接入 */
  public async claimPairing(userId: string, rawInput: unknown): Promise<RemoteClaimPairingResult> {
    const input = RemoteClaimPairingInputSchema.parse(rawInput);
    const code = input.code.trim().toUpperCase();
    const rows = await this.db.query<PairingRow>(`${PAIRING_SELECT} WHERE p.code_hash = $1`, [sha256(code)]);
    const pairing = rows[0];
    if (!pairing || pairing.user_id !== userId) {
      // 配对码存在但账号不匹配：同样计一次试错，避免跨账号探测
      if (pairing) await this.bumpAttempts(pairing.id);
      throw new CloudApiError(REMOTE_ERRORS.PAIRING_NOT_FOUND, 404, "配对码无效或不属于当前账号");
    }
    if (pairing.revoked) throw new CloudApiError(REMOTE_ERRORS.PAIRING_REVOKED, 403, "该配对已被撤销");
    if (pairing.paired_at !== null) throw new CloudApiError(REMOTE_ERRORS.PAIRING_CLAIMED, 409, "该配对码已被使用");
    if (Number(pairing.expires_at) <= Date.now()) {
      throw new CloudApiError(REMOTE_ERRORS.PAIRING_EXPIRED, 410, "配对码已过期，请在桌面端重新生成");
    }
    if (Number(pairing.attempts) >= relayConfig.remotePairingMaxAttempts) {
      throw new CloudApiError(REMOTE_ERRORS.TOO_MANY_ATTEMPTS, 429, "配对码试错次数过多，已作废，请重新生成");
    }

    const clientToken = randomToken(32);
    const updated = await this.db.query<{ id: string }>(
      `UPDATE remote_pairings
       SET client_name = $1, client_token_hash = $2, code_hash = NULL, paired_at = $3
       WHERE id = $4 AND paired_at IS NULL AND revoked = FALSE
       RETURNING id`,
      [input.clientName, sha256(clientToken), Date.now(), pairing.id]
    );
    if (updated.length === 0) {
      throw new CloudApiError(REMOTE_ERRORS.PAIRING_CLAIMED, 409, "该配对码已被使用");
    }
    return {
      pairingId: pairing.id,
      hostId: pairing.host_id,
      hostName: pairing.host_name,
      platform: pairing.platform,
      clientToken,
      ...(pairing.host_public_key ? { hostPublicKeyB64: pairing.host_public_key } : {}),
      ...(pairing.protocol_version === null ? {} : { protocolVersion: Number(pairing.protocol_version) }),
      ...(parseCapabilities(pairing.capabilities) ? { capabilities: parseCapabilities(pairing.capabilities) } : {}),
      ...(pairing.min_client_protocol_version === null
        ? {}
        : { minClientProtocolVersion: Number(pairing.min_client_protocol_version) })
    };
  }

  public async listPairings(userId: string): Promise<RemotePairing[]> {
    const rows = await this.db.query<PairingRow>(
      `${PAIRING_SELECT} WHERE p.user_id = $1 ORDER BY p.created_at DESC`,
      [userId]
    );
    return rows.map(pairingView);
  }

  public async revokePairing(userId: string, pairingId: string): Promise<{ revoked: boolean }> {
    const rows = await this.db.query<{ id: string }>(
      "UPDATE remote_pairings SET revoked = TRUE, code_hash = NULL WHERE id = $1 AND user_id = $2 RETURNING id",
      [pairingId, userId]
    );
    return { revoked: rows.length > 0 };
  }

  /** 兑换失败时累计试错次数（超过上限后该配对码作废） */
  private async bumpAttempts(pairingId: string): Promise<void> {
    await this.db.query(
      "UPDATE remote_pairings SET attempts = attempts + 1 WHERE id = $1 AND paired_at IS NULL",
      [pairingId]
    );
  }

  // ---------- WebSocket 接入鉴权 ----------

  /** 宿主接入：hostToken + pairingId 必须同属一个宿主且配对未被撤销 */
  public async authHost(token: string, pairingId: string): Promise<RemoteSocketAuth | null> {
    const rows = await this.db.query<{ pairing_id: string; host_id: string; user_id: string; revoked: boolean }>(
      `SELECT p.id AS pairing_id, p.host_id, p.user_id, p.revoked
       FROM remote_hosts h
       JOIN remote_pairings p ON p.host_id = h.id
       WHERE h.host_token_hash = $1 AND p.id = $2`,
      [sha256(token), pairingId]
    );
    const row = rows[0];
    if (!row || row.revoked) return null;
    return { pairingId: row.pairing_id, hostId: row.host_id, userId: row.user_id, role: "host" };
  }

  /** 客户端接入：clientToken 定位配对（配对必须已兑换且未被撤销） */
  public async authClient(token: string): Promise<RemoteSocketAuth | null> {
    const rows = await this.db.query<{ pairing_id: string; host_id: string; user_id: string; revoked: boolean }>(
      `SELECT id AS pairing_id, host_id, user_id, revoked
       FROM remote_pairings WHERE client_token_hash = $1`,
      [sha256(token)]
    );
    const row = rows[0];
    if (!row || row.revoked) return null;
    return { pairingId: row.pairing_id, hostId: row.host_id, userId: row.user_id, role: "client" };
  }

  public async touchHostOnline(hostId: string) {
    await this.db.query("UPDATE remote_hosts SET last_online_at = $1 WHERE id = $2", [Date.now(), hostId]);
  }
}
