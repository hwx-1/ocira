import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import {
  AUTH_RPC_ERRORS,
  AuthLoginInputSchema,
  AuthSetupInputSchema,
  AuthVerifyInputSchema,
  type AuthSession,
  type AuthStatusResult,
  type AuthVerifyResult
} from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";

/** 携带 JSON-RPC 错误码的业务异常，由 ws-server 统一转换为 error 响应 */
export class AuthRpcError extends Error {
  constructor(public code: number, message: string) {
    super(message);
    this.name = "AuthRpcError";
  }
}

const SCRYPT_KEYLEN = 64;

function hashPassword(password: string, saltHex: string): string {
  return scryptSync(password, Buffer.from(saltHex, "hex"), SCRYPT_KEYLEN).toString("hex");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * 本机访问鉴权服务（personal 模式）。
 * - 密码 scrypt 加盐哈希落 SQLite，明文永不落盘；
 * - 会话 Token 明文只存在于客户端，服务端仅存 SHA-256 摘要；
 * - 未初始化密码前 isOpenAccess() 为 true，Daemon 保持开放接入（兼容历史客户端）；
 *   初始化后所有连接必须先 login / verify 才能调用业务方法。
 */
export class AuthService {
  private loginFailures: number[] = [];

  constructor() {
    daemonDb.pruneExpiredAuthSessions();
  }

  public isInitialized(): boolean {
    return daemonDb.getAuthCredential() !== undefined;
  }

  public isOpenAccess(): boolean {
    return !this.isInitialized();
  }

  public status(authenticated: boolean): AuthStatusResult {
    return { initialized: this.isInitialized(), authenticated, mode: daemonConfig.mode };
  }

  /** 首次设置访问密码：仅允许一次，成功后直接签发会话（免二次登录） */
  public setup(rawParams: unknown): AuthSession {
    const params = AuthSetupInputSchema.parse(rawParams);
    if (this.isInitialized()) {
      throw new AuthRpcError(AUTH_RPC_ERRORS.ALREADY_INITIALIZED, "访问密码已设置，请直接登录");
    }
    const salt = randomBytes(16).toString("hex");
    daemonDb.setAuthCredential(hashPassword(params.password, salt), salt);
    // 设置密码即刻启用鉴权：作废所有历史会话，保证状态干净
    daemonDb.deleteAllAuthSessions();
    console.log("[Daemon] 访问密码已初始化，连接级鉴权已启用");
    return this.issueSession(params.deviceName ?? "unknown-device");
  }

  public login(rawParams: unknown): AuthSession {
    const params = AuthLoginInputSchema.parse(rawParams);
    const credential = daemonDb.getAuthCredential();
    if (!credential) {
      throw new AuthRpcError(AUTH_RPC_ERRORS.NOT_INITIALIZED, "尚未设置访问密码，请先完成初始化");
    }
    this.assertNotRateLimited();

    const candidate = Buffer.from(hashPassword(params.password, credential.salt), "hex");
    const expected = Buffer.from(credential.password_hash, "hex");
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
      this.recordLoginFailure();
      throw new AuthRpcError(AUTH_RPC_ERRORS.INVALID_CREDENTIALS, "访问密码错误");
    }
    this.loginFailures = [];
    return this.issueSession(params.deviceName ?? "unknown-device");
  }

  public verify(rawParams: unknown): AuthVerifyResult {
    const params = AuthVerifyInputSchema.parse(rawParams);
    const session = daemonDb.getAuthSession(hashToken(params.token));
    if (!session || session.expires_at <= Date.now()) {
      return { valid: false };
    }
    daemonDb.touchAuthSession(hashToken(params.token));
    return { valid: true, expiresAt: session.expires_at };
  }

  public logout(rawParams: unknown): { revoked: boolean } {
    const params = AuthVerifyInputSchema.parse(rawParams);
    return { revoked: daemonDb.deleteAuthSession(hashToken(params.token)) > 0 };
  }

  /** Token 是否有效（供 ws-server 对已鉴权连接做低成本复核） */
  public isTokenValid(token: string): boolean {
    const session = daemonDb.getAuthSession(hashToken(token));
    return Boolean(session && session.expires_at > Date.now());
  }

  /**
   * 进程内可信组件（cloud-link 回环接入）专用：直接签发本地会话。
   * 仅限同进程调用，不对外暴露任何 RPC 入口。
   */
  public createTrustedSession(deviceName: string): AuthSession {
    return this.issueSession(deviceName);
  }

  private issueSession(deviceName: string): AuthSession {
    const token = randomBytes(32).toString("hex");
    const expiresAt = Date.now() + daemonConfig.authTokenTtlMs;
    daemonDb.createAuthSession({ tokenHash: hashToken(token), deviceName, expiresAt });
    return { token, expiresAt, deviceName };
  }

  private assertNotRateLimited() {
    const windowStart = Date.now() - daemonConfig.authLoginLockMs;
    this.loginFailures = this.loginFailures.filter((ts) => ts > windowStart);
    if (this.loginFailures.length >= daemonConfig.authLoginMaxFailures) {
      const retryAfterMs = this.loginFailures[0] + daemonConfig.authLoginLockMs - Date.now();
      throw new AuthRpcError(
        AUTH_RPC_ERRORS.RATE_LIMITED,
        `失败次数过多，请 ${Math.max(1, Math.ceil(retryAfterMs / 1000))} 秒后重试`
      );
    }
  }

  private recordLoginFailure() {
    this.loginFailures.push(Date.now());
  }
}

export const authService = new AuthService();