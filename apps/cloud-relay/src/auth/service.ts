import {
  CLOUD_ERRORS,
  CloudDesktopFlowCompleteInputSchema,
  CloudEmailCodeLoginInputSchema,
  CloudEmailCodeSendInputSchema,
  CloudForgotPasswordInputSchema,
  CloudLoginInputSchema,
  CloudOAuthProviderSchema,
  CloudPhoneCodeLoginInputSchema,
  CloudPhoneCodeSendInputSchema,
  CloudRegisterInputSchema,
  CloudResendCodeInputSchema,
  CloudResetPasswordInputSchema,
  CloudVerifyEmailInputSchema,
  maskCloudPhone,
  type CloudOAuthProvider,
  type CloudSession,
  type CloudUserProfile
} from "@myagent/protocol-sdk";
import { relayConfig } from "../config.js";
import type { RelayDb, RelayQuery } from "../db/index.js";
import { sendVerificationEmail } from "../email/mailer.js";
import { sendVerificationSms, SmsNotConfiguredError } from "../sms/sender.js";
import {
  hashPassword,
  newSalt,
  randomId,
  randomNumericCode,
  randomToken,
  sha256,
  signAccessToken,
  verifyPassword
} from "./tokens.js";

/** 携带云端错误码 + HTTP 状态的业务异常，由 HTTP 层统一序列化 */
export class CloudApiError extends Error {
  constructor(public code: number, public httpStatus: number, message: string) {
    super(message);
    this.name = "CloudApiError";
  }
}

interface UserRow {
  id: string;
  email: string | null;
  phone: string | null;
  password_hash: string | null;
  password_salt: string | null;
  email_verified: boolean;
  phone_verified: boolean;
  display_name: string;
  status: string;
  created_at: number;
  last_login_at: number | null;
}

interface SessionRow {
  token_hash: string;
  user_id: string;
  device_name: string;
  expires_at: number;
  revoked: boolean;
  replaced_by: string | null;
}

function toProfile(row: UserRow): CloudUserProfile {
  return {
    id: row.id,
    email: row.email ?? "",
    emailVerified: Boolean(row.email_verified),
    phone: row.phone ?? null,
    phoneVerified: Boolean(row.phone_verified),
    displayName: row.display_name,
    createdAt: Number(row.created_at)
  };
}

/**
 * 云端账号业务层：邮箱验证码免密登录（自动注册）/ OAuth / 双 Token 会话。
 * 一个账号通三端：Web / 桌面 / 手机共用同一套会话，云端不涉及任何本机设备接入。
 * 密码注册登录仅为历史客户端兼容保留，Web / 桌面端已全面改用验证码与 OAuth。
 * 数据全部落 Postgres（生产 Supabase，开发 PGlite），长期凭证只存哈希。
 */
export class AccountService {
  constructor(private db: RelayDb) {}

  // ---------- 邮箱验证码免密登录（Web / 桌面端主入口） ----------

  /** 发送登录验证码：不区分注册/登录（不暴露邮箱是否已注册）；60s 限频 */
  public async sendLoginCode(raw: unknown): Promise<{ sent: boolean }> {
    const input = CloudEmailCodeSendInputSchema.parse(raw);
    const rows = await this.db.query<{ created_at: number }>(
      "SELECT created_at FROM email_codes WHERE email = $1 AND purpose = $2",
      [input.email, "login"]
    );
    if (rows[0] && Date.now() - Number(rows[0].created_at) < 60_000) {
      throw new CloudApiError(CLOUD_ERRORS.RATE_LIMITED, 429, "发送过于频繁，请 1 分钟后再试");
    }
    await this.issueEmailCode(input.email, "login");
    return { sent: true };
  }

  /** 验证码登录：证明邮箱所有权即登录；未注册邮箱自动建号（免密、邮箱已验证） */
  public async loginWithEmailCode(raw: unknown): Promise<CloudSession> {
    const input = CloudEmailCodeLoginInputSchema.parse(raw);
    await this.consumeEmailCode(input.email, input.code, "login");
    let user = await this.findUserByEmail(input.email);
    if (!user) {
      const id = randomId("usr");
      await this.db.query(
        "INSERT INTO users (id, email, email_verified, display_name, created_at) VALUES ($1, $2, TRUE, $3, $4)",
        [id, input.email, input.email.split("@")[0], Date.now()]
      );
      user = await this.mustFindUserById(id);
    } else if (!user.email_verified) {
      await this.db.query("UPDATE users SET email_verified = TRUE WHERE id = $1", [user.id]);
      user = await this.mustFindUserById(user.id);
    }
    if (user.status !== "active") {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 403, "账号已被禁用");
    }
    await this.db.query("UPDATE users SET last_login_at = $1 WHERE id = $2", [Date.now(), user.id]);
    return this.issueSession(user, input.deviceName ?? "Web 工作台");
  }

  // ---------- 手机号短信验证码免密登录（桌面 / 手机 / Web 通用） ----------

  /** 发送短信登录验证码：不区分注册/登录（不暴露手机号是否已注册）；60s 限频 */
  public async sendPhoneLoginCode(raw: unknown): Promise<{ sent: boolean }> {
    const input = CloudPhoneCodeSendInputSchema.parse(raw);
    const rows = await this.db.query<{ created_at: number }>(
      "SELECT created_at FROM phone_codes WHERE phone = $1 AND purpose = $2",
      [input.phone, "login"]
    );
    if (rows[0] && Date.now() - Number(rows[0].created_at) < 60_000) {
      throw new CloudApiError(CLOUD_ERRORS.RATE_LIMITED, 429, "发送过于频繁，请 1 分钟后再试");
    }
    await this.issuePhoneCode(input.phone, "login");
    return { sent: true };
  }

  /** 短信验证码登录：证明手机号所有权即登录；未注册手机号自动建号（免密、手机号已验证） */
  public async loginWithPhoneCode(raw: unknown): Promise<CloudSession> {
    const input = CloudPhoneCodeLoginInputSchema.parse(raw);
    await this.consumePhoneCode(input.phone, input.code, "login");
    let user = await this.findUserByPhone(input.phone);
    if (!user) {
      const id = randomId("usr");
      await this.db.query(
        "INSERT INTO users (id, email, phone, email_verified, phone_verified, display_name, created_at) VALUES ($1, NULL, $2, FALSE, TRUE, $3, $4)",
        [id, input.phone, maskCloudPhone(input.phone), Date.now()]
      );
      user = await this.mustFindUserById(id);
    } else if (!user.phone_verified) {
      await this.db.query("UPDATE users SET phone_verified = TRUE WHERE id = $1", [user.id]);
      user = await this.mustFindUserById(user.id);
    }
    if (user.status !== "active") {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 403, "账号已被禁用");
    }
    await this.db.query("UPDATE users SET last_login_at = $1 WHERE id = $2", [Date.now(), user.id]);
    return this.issueSession(user, input.deviceName ?? "Web 工作台");
  }

  private async issuePhoneCode(phone: string, purpose: "login" | "register") {
    const code = randomNumericCode(6);
    const now = Date.now();
    await this.db.query(
      `INSERT INTO phone_codes (phone, purpose, code_hash, expires_at, attempts, created_at)
       VALUES ($1, $2, $3, $4, 0, $5)
       ON CONFLICT (phone, purpose) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, created_at = EXCLUDED.created_at`,
      [phone, purpose, sha256(code), now + relayConfig.phoneCodeTtlMs, now]
    );
    try {
      await sendVerificationSms(phone, code, purpose);
    } catch (err) {
      // 发送失败不保留冷却记录，避免用户被无谓限频 60 秒
      await this.db.query("DELETE FROM phone_codes WHERE phone = $1 AND purpose = $2 AND created_at = $3", [phone, purpose, now]).catch(() => undefined);
      if (err instanceof SmsNotConfiguredError) {
        throw new CloudApiError(CLOUD_ERRORS.SMS_NOT_CONFIGURED, 503, err.message);
      }
      throw err;
    }
  }

  private async consumePhoneCode(phone: string, code: string, purpose: "login" | "register") {
    const rows = await this.db.query<{ code_hash: string; expires_at: number; attempts: number }>(
      "SELECT code_hash, expires_at, attempts FROM phone_codes WHERE phone = $1 AND purpose = $2",
      [phone, purpose]
    );
    const record = rows[0];
    if (!record || Number(record.expires_at) <= Date.now()) {
      throw new CloudApiError(CLOUD_ERRORS.INVALID_CODE, 400, "验证码不存在或已过期，请重新获取");
    }
    if (record.attempts >= relayConfig.phoneCodeMaxAttempts) {
      throw new CloudApiError(CLOUD_ERRORS.RATE_LIMITED, 429, "试错次数过多，请重新获取验证码");
    }
    if (sha256(code) !== record.code_hash) {
      await this.db.query("UPDATE phone_codes SET attempts = attempts + 1 WHERE phone = $1 AND purpose = $2", [
        phone,
        purpose
      ]);
      throw new CloudApiError(CLOUD_ERRORS.INVALID_CODE, 400, "验证码错误");
    }
    await this.db.query("DELETE FROM phone_codes WHERE phone = $1 AND purpose = $2", [phone, purpose]);
  }

  // ---------- 注册与邮箱验证（历史客户端兼容） ----------

  public async register(raw: unknown): Promise<{ email: string; verificationRequired: boolean }> {
    const input = CloudRegisterInputSchema.parse(raw);
    const existing = await this.findUserByEmail(input.email);
    if (existing && existing.email_verified) {
      throw new CloudApiError(CLOUD_ERRORS.EMAIL_TAKEN, 409, "该邮箱已注册，请直接登录");
    }
    const salt = newSalt();
    const hash = hashPassword(input.password, salt);
    if (existing) {
      // 未激活的旧注册：允许覆盖密码并重发验证码
      await this.db.query("UPDATE users SET password_hash = $1, password_salt = $2, display_name = $3 WHERE id = $4", [
        hash,
        salt,
        input.displayName ?? existing.display_name,
        existing.id
      ]);
    } else {
      await this.db.query(
        "INSERT INTO users (id, email, password_hash, password_salt, email_verified, display_name, created_at) VALUES ($1, $2, $3, $4, FALSE, $5, $6)",
        [randomId("usr"), input.email, hash, salt, input.displayName ?? input.email.split("@")[0], Date.now()]
      );
    }
    await this.issueEmailCode(input.email, "register");
    return { email: input.email, verificationRequired: true };
  }

  public async verifyEmail(raw: unknown): Promise<CloudSession> {
    const input = CloudVerifyEmailInputSchema.parse(raw);
    await this.consumeEmailCode(input.email, input.code, "register");
    await this.db.query("UPDATE users SET email_verified = TRUE WHERE email = $1", [input.email]);
    const user = await this.mustFindUserByEmail(input.email);
    // 验证通过即登录，免二次输入密码
    return this.issueSession(user, "Web 工作台");
  }

  /** 核验并消费验证码（免密登录 / 注册激活 / 重置密码共用），限次防爆破 */
  private async consumeEmailCode(email: string, code: string, purpose: "login" | "register" | "reset") {
    const rows = await this.db.query<{ code_hash: string; expires_at: number; attempts: number }>(
      "SELECT code_hash, expires_at, attempts FROM email_codes WHERE email = $1 AND purpose = $2",
      [email, purpose]
    );
    const record = rows[0];
    if (!record || Number(record.expires_at) <= Date.now()) {
      throw new CloudApiError(CLOUD_ERRORS.INVALID_CODE, 400, "验证码不存在或已过期，请重新获取");
    }
    if (record.attempts >= relayConfig.emailCodeMaxAttempts) {
      throw new CloudApiError(CLOUD_ERRORS.RATE_LIMITED, 429, "试错次数过多，请重新获取验证码");
    }
    if (sha256(code) !== record.code_hash) {
      await this.db.query("UPDATE email_codes SET attempts = attempts + 1 WHERE email = $1 AND purpose = $2", [
        email,
        purpose
      ]);
      throw new CloudApiError(CLOUD_ERRORS.INVALID_CODE, 400, "验证码错误");
    }
    await this.db.query("DELETE FROM email_codes WHERE email = $1 AND purpose = $2", [email, purpose]);
  }

  public async resendCode(raw: unknown): Promise<{ sent: boolean }> {
    const input = CloudResendCodeInputSchema.parse(raw);
    const user = await this.findUserByEmail(input.email);
    if (!user) {
      // 不暴露邮箱是否存在
      return { sent: true };
    }
    if (user.email_verified) return { sent: true };
    const rows = await this.db.query<{ created_at: number }>(
      "SELECT created_at FROM email_codes WHERE email = $1 AND purpose = $2",
      [input.email, "register"]
    );
    if (rows[0] && Date.now() - Number(rows[0].created_at) < 60_000) {
      throw new CloudApiError(CLOUD_ERRORS.RATE_LIMITED, 429, "发送过于频繁，请 1 分钟后再试");
    }
    await this.issueEmailCode(input.email, "register");
    return { sent: true };
  }

  private async issueEmailCode(email: string, purpose: "login" | "register" | "reset") {
    const code = randomNumericCode(6);
    const now = Date.now();
    await this.db.query(
      `INSERT INTO email_codes (email, purpose, code_hash, expires_at, attempts, created_at)
       VALUES ($1, $2, $3, $4, 0, $5)
       ON CONFLICT (email, purpose) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, created_at = EXCLUDED.created_at`,
      [email, purpose, sha256(code), now + relayConfig.emailCodeTtlMs, now]
    );
    await sendVerificationEmail(email, code, purpose);
  }

  // ---------- 找回密码 ----------

  /** 发送重置验证码：不暴露邮箱是否存在；60s 内重复请求静默忽略 */
  public async forgotPassword(raw: unknown): Promise<{ sent: boolean }> {
    const input = CloudForgotPasswordInputSchema.parse(raw);
    const user = await this.findUserByEmail(input.email);
    if (!user || user.status !== "active") return { sent: true };
    const rows = await this.db.query<{ created_at: number }>(
      "SELECT created_at FROM email_codes WHERE email = $1 AND purpose = $2",
      [input.email, "reset"]
    );
    if (rows[0] && Date.now() - Number(rows[0].created_at) < 60_000) return { sent: true };
    await this.issueEmailCode(input.email, "reset");
    return { sent: true };
  }

  /** 重置密码：验证码证明邮箱所有权 → 设置新密码 + 标记邮箱已验证 + 吊销全部会话 */
  public async resetPassword(raw: unknown): Promise<{ reset: boolean }> {
    const input = CloudResetPasswordInputSchema.parse(raw);
    await this.consumeEmailCode(input.email, input.code, "reset");
    const user = await this.findUserByEmail(input.email);
    if (!user) {
      throw new CloudApiError(CLOUD_ERRORS.INVALID_CODE, 400, "账号不存在，请先注册");
    }
    const salt = newSalt();
    await this.db.query(
      "UPDATE users SET password_hash = $1, password_salt = $2, email_verified = TRUE WHERE id = $3",
      [hashPassword(input.newPassword, salt), salt, user.id]
    );
    // 密码已变更：所有旧会话（含 refreshToken）立即失效，全端重新登录
    await this.db.query("UPDATE auth_sessions SET revoked = TRUE WHERE user_id = $1", [user.id]);
    return { reset: true };
  }

  // ---------- 会话（login 为历史客户端兼容的密码登录） ----------

  /** @deprecated 密码登录仅为历史客户端兼容保留，新客户端一律走 loginWithEmailCode / OAuth */
  public async login(raw: unknown): Promise<CloudSession> {
    const input = CloudLoginInputSchema.parse(raw);
    const user = await this.findUserByEmail(input.email);
    if (!user || !user.password_hash || !user.password_salt) {
      throw new CloudApiError(CLOUD_ERRORS.INVALID_CREDENTIALS, 401, "邮箱或密码错误");
    }
    if (!verifyPassword(input.password, user.password_salt, user.password_hash)) {
      throw new CloudApiError(CLOUD_ERRORS.INVALID_CREDENTIALS, 401, "邮箱或密码错误");
    }
    if (!user.email_verified) {
      throw new CloudApiError(CLOUD_ERRORS.EMAIL_NOT_VERIFIED, 403, "邮箱尚未验证，请先完成验证码激活");
    }
    if (user.status !== "active") {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 403, "账号已被禁用");
    }
    await this.db.query("UPDATE users SET last_login_at = $1 WHERE id = $2", [Date.now(), user.id]);
    return this.issueSession(user, input.deviceName ?? "未命名客户端");
  }

  /** 旋转式刷新：旧 refreshToken 即刻作废；检测到已作废 token 被重放时吊销该用户全部会话 */
  public async refresh(rawRefreshToken: string): Promise<CloudSession> {
    const tokenHash = sha256(rawRefreshToken);
    const result = await this.db.transaction(async tx => {
      // Serialize rotations per owner before locking any of their sessions.
      // A replay can revoke all sessions, including the just-issued successor.
      const [user] = await tx.query<UserRow>(
        "SELECT * FROM users WHERE id = (SELECT user_id FROM auth_sessions WHERE token_hash = $1) FOR UPDATE",
        [tokenHash]
      );
      if (!user) throw new CloudApiError(CLOUD_ERRORS.INVALID_REFRESH_TOKEN, 401, "会话不存在，请重新登录");
      const [session] = await tx.query<SessionRow>(
        "SELECT * FROM auth_sessions WHERE user_id = $1 AND token_hash = $2 FOR UPDATE",
        [user.id, tokenHash]
      );
      if (!session) throw new CloudApiError(CLOUD_ERRORS.INVALID_REFRESH_TOKEN, 401, "会话不存在，请重新登录");
      if (session.revoked) {
        // Throwing inside the transaction would undo the revocation.
        await tx.query("UPDATE auth_sessions SET revoked = TRUE WHERE user_id = $1", [user.id]);
        return null;
      }
      if (Number(session.expires_at) <= Date.now()) {
        throw new CloudApiError(CLOUD_ERRORS.INVALID_REFRESH_TOKEN, 401, "会话已过期，请重新登录");
      }
      if (user.status !== "active") throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 403, "账号已被禁用");
      const next = await this.issueSession(user, session.device_name, tx);
      await tx.query("UPDATE auth_sessions SET revoked = TRUE, replaced_by = $1 WHERE token_hash = $2",
        [sha256(next.refreshToken), tokenHash]);
      return next;
    });
    if (!result) throw new CloudApiError(CLOUD_ERRORS.INVALID_REFRESH_TOKEN, 401, "检测到会话重放，已吊销全部会话，请重新登录");
    return result;
  }

  public async logout(rawRefreshToken: string): Promise<{ revoked: boolean }> {
    const result = await this.db.query(
      "UPDATE auth_sessions SET revoked = TRUE WHERE token_hash = $1 AND revoked = FALSE RETURNING token_hash",
      [sha256(rawRefreshToken)]
    );
    return { revoked: result.length > 0 };
  }

  public async me(userId: string): Promise<CloudUserProfile> {
    return toProfile(await this.mustFindUserById(userId));
  }

  private async issueSession(user: UserRow, deviceName: string, db: RelayQuery = this.db): Promise<CloudSession> {
    const refreshToken = randomToken(32);
    const now = Date.now();
    const refreshExpiresAt = now + relayConfig.refreshTokenTtlMs;
    await db.query(
      "INSERT INTO auth_sessions (token_hash, user_id, device_name, expires_at, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $5)",
      [sha256(refreshToken), user.id, deviceName, refreshExpiresAt, now]
    );
    const access = await signAccessToken(user.id, user.email ?? "", user.phone ?? null);
    return {
      accessToken: access.token,
      refreshToken,
      accessExpiresAt: access.expiresAt,
      refreshExpiresAt,
      user: toProfile(user)
    };
  }

  // ---------- OAuth（GitHub / Google 授权码流程） ----------

  public oauthConfigured(provider: CloudOAuthProvider): boolean {
    const conf = relayConfig.oauth[provider];
    return Boolean(conf.clientId && conf.clientSecret);
  }

  public async oauthStart(
    rawProvider: string,
    publicUrl: string,
    desktopFlowId?: string,
    options?: { validateWebFlow?: boolean }
  ): Promise<{ authorizeUrl: string }> {
    const provider = CloudOAuthProviderSchema.parse(rawProvider);
    if (!this.oauthConfigured(provider)) {
      throw new CloudApiError(CLOUD_ERRORS.OAUTH_NOT_CONFIGURED, 503, `服务端尚未配置 ${provider} OAuth 应用`);
    }
    // 桌面端 Codex 式浏览器授权：flowId 编入 state，回调侧据此暂存会话供桌面轮询
    if (desktopFlowId !== undefined && !/^[A-Za-z0-9_-]{16,64}$/.test(desktopFlowId)) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "桌面授权 flowId 非法");
    }
    if (desktopFlowId !== undefined && options?.validateWebFlow) {
      const flows = await this.db.query<{ expires_at: number; consumed: boolean }>(
        "SELECT expires_at, consumed FROM desktop_web_flows WHERE flow_id = $1",
        [desktopFlowId]
      );
      const flow = flows[0];
      if (!flow || flow.consumed || Number(flow.expires_at) <= Date.now()) {
        throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "桌面授权请求无效或已过期，请回到桌面端重新发起");
      }
    }
    const state = desktopFlowId === undefined ? randomToken(24) : `df.${desktopFlowId}`;
    await this.db.query(
      `INSERT INTO oauth_flows (state, provider, expires_at, created_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (state) DO UPDATE SET provider = EXCLUDED.provider, otc_hash = NULL, user_id = NULL, expires_at = EXCLUDED.expires_at, consumed = FALSE, created_at = EXCLUDED.created_at`,
      [state, provider, Date.now() + 10 * 60_000, Date.now()]
    );
    const redirectUri = `${publicUrl}/v1/auth/oauth/${provider}/callback`;
    const conf = relayConfig.oauth[provider];
    const url =
      provider === "github"
        ? `https://github.com/login/oauth/authorize?client_id=${conf.clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&scope=${encodeURIComponent("read:user user:email")}`
        : `https://accounts.google.com/o/oauth2/v2/auth?client_id=${conf.clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=${state}&scope=${encodeURIComponent("openid email profile")}`;
    return { authorizeUrl: url };
  }

  /** 提供商回调：换 token → 拉取邮箱 → 建号/绑定 → 生成一次性兑换码 otc */
  public async oauthCallback(rawProvider: string, code: string, state: string, publicUrl: string): Promise<{ otc: string; desktopFlowId: string | null }> {
    const provider = CloudOAuthProviderSchema.parse(rawProvider);
    const flows = await this.db.query<{ state: string; expires_at: number; consumed: boolean }>(
      "SELECT state, expires_at, consumed FROM oauth_flows WHERE state = $1 AND provider = $2",
      [state, provider]
    );
    const flow = flows[0];
    if (!flow || flow.consumed || Number(flow.expires_at) <= Date.now()) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "OAuth 状态无效或已过期，请重新发起登录");
    }
    const redirectUri = `${publicUrl}/v1/auth/oauth/${provider}/callback`;
    const identity =
      provider === "github" ? await this.fetchGithubIdentity(code, redirectUri) : await this.fetchGoogleIdentity(code, redirectUri);

    const user = await this.findOrCreateOAuthUser(provider, identity);
    const otc = randomToken(24);
    await this.db.query(
      "UPDATE oauth_flows SET otc_hash = $1, user_id = $2, expires_at = $3 WHERE state = $4",
      [sha256(otc), user.id, Date.now() + 5 * 60_000, state]
    );
    const suffix = state.match(/^df\.([A-Za-z0-9_-]{16,64})$/);
    return { otc, desktopFlowId: suffix ? suffix[1] : null };
  }

  /** 桌面授权发起：生成 flowId 与授权 URL（公开入口，限流防滥用） */
  public async startDesktopFlow(rawProvider: string, publicUrl: string): Promise<{ flowId: string; authUrl: string }> {
    const flowId = randomToken(24);
    const { authorizeUrl } = await this.oauthStart(rawProvider, publicUrl, flowId);
    return { flowId, authUrl: authorizeUrl };
  }

  /** 桌面授权发起（统一 Web 登录页）：生成 flowId 与 Web 登录地址（支持邮箱/手机号/OAuth） */
  public async startDesktopWebFlow(): Promise<{ flowId: string; authUrl: string }> {
    const flowId = randomToken(24);
    const now = Date.now();
    await this.db.query(
      "INSERT INTO desktop_web_flows (flow_id, expires_at, consumed, created_at) VALUES ($1, $2, FALSE, $3)",
      [flowId, now + 5 * 60_000, now]
    );
    return { flowId, authUrl: `${relayConfig.webAppUrl}/login?desktop_flow=${encodeURIComponent(flowId)}` };
  }

  /** Web 侧完成桌面授权：核验已登录用户身份与未消费 flowId，签发独立桌面端会话供轮询取走 */
  public async completeDesktopWebFlow(userId: string, raw: unknown): Promise<{ completed: boolean }> {
    const input = CloudDesktopFlowCompleteInputSchema.parse(raw);
    const rows = await this.db.query<{ expires_at: number; consumed: boolean }>(
      "SELECT expires_at, consumed FROM desktop_web_flows WHERE flow_id = $1",
      [input.flowId]
    );
    const flow = rows[0];
    if (!flow || flow.consumed || Number(flow.expires_at) <= Date.now()) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "桌面授权请求无效或已过期，请回到桌面端重新发起");
    }
    const consumed = await this.db.query<{ flow_id: string }>(
      "UPDATE desktop_web_flows SET consumed = TRUE WHERE flow_id = $1 AND consumed = FALSE RETURNING flow_id",
      [input.flowId]
    );
    if (consumed.length === 0) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "桌面授权请求已完成，请回到桌面端查看");
    }
    const user = await this.mustFindUserById(userId);
    if (user.status !== "active") {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 403, "账号已被禁用");
    }
    const session = await this.issueSession(user, "Ocira 桌面端");
    await this.db.query(
      `INSERT INTO desktop_auth_pending (flow_id, session_json, expires_at, consumed, created_at)
       VALUES ($1, $2, $3, FALSE, $4)
       ON CONFLICT (flow_id) DO UPDATE SET session_json = EXCLUDED.session_json, expires_at = EXCLUDED.expires_at, consumed = FALSE, created_at = EXCLUDED.created_at`,
      [input.flowId, JSON.stringify(session), Date.now() + 5 * 60_000, Date.now()]
    );
    return { completed: true };
  }

  /** 回调侧：otc 立即兑换会话并暂存（5 分钟、单次消费），浏览器展示完成页 */
  public async completeDesktopFlow(flowId: string, otc: string): Promise<void> {
    const session = await this.oauthExchange(otc, "Ocira 桌面端");
    await this.db.query("UPDATE desktop_web_flows SET consumed = TRUE WHERE flow_id = $1", [flowId]);
    await this.db.query(
      `INSERT INTO desktop_auth_pending (flow_id, session_json, expires_at, consumed, created_at)
       VALUES ($1, $2, $3, FALSE, $4)
       ON CONFLICT (flow_id) DO UPDATE SET session_json = EXCLUDED.session_json, expires_at = EXCLUDED.expires_at, consumed = FALSE, created_at = EXCLUDED.created_at`,
      [flowId, JSON.stringify(session), Date.now() + 5 * 60_000, Date.now()]
    );
  }

  /** 桌面轮询：pending → success（一次性取走）/ expired */
  public async pollDesktopFlow(flowId: string): Promise<{ status: "pending" | "success" | "expired"; session?: CloudSession }> {
    const rows = await this.db.query<{ session_json: string; expires_at: number; consumed: boolean }>(
      "SELECT session_json, expires_at, consumed FROM desktop_auth_pending WHERE flow_id = $1",
      [flowId]
    );
    const row = rows[0];
    if (row) {
      if (row.consumed) return { status: "pending" };
      if (Number(row.expires_at) <= Date.now()) return { status: "expired" };
      await this.db.query("UPDATE desktop_auth_pending SET consumed = TRUE WHERE flow_id = $1", [flowId]);
      return { status: "success", session: JSON.parse(row.session_json) as CloudSession };
    }
    const webFlows = await this.db.query<{ expires_at: number; consumed: boolean }>(
      "SELECT expires_at, consumed FROM desktop_web_flows WHERE flow_id = $1",
      [flowId]
    );
    if (webFlows[0] && (webFlows[0].consumed || Number(webFlows[0].expires_at) <= Date.now())) {
      return { status: "expired" };
    }
    return { status: "pending" };
  }

  public async cancelDesktopFlow(flowId: string): Promise<boolean> {
    const pending = await this.db.query<{ flow_id: string }>(
      "UPDATE desktop_auth_pending SET consumed = TRUE WHERE flow_id = $1 AND consumed = FALSE RETURNING flow_id",
      [flowId]
    );
    const web = await this.db.query<{ flow_id: string }>(
      "UPDATE desktop_web_flows SET consumed = TRUE WHERE flow_id = $1 AND consumed = FALSE RETURNING flow_id",
      [flowId]
    );
    return pending.length > 0 || web.length > 0;
  }

  /** Web 端凭 otc 一次性兑换双 Token 会话（otc 走 URL，短时效 + 单次消费防截获复用） */
  public async oauthExchange(rawOtc: string, deviceName?: string): Promise<CloudSession> {
    const rows = await this.db.query<{ state: string; user_id: string | null; expires_at: number; consumed: boolean }>(
      "SELECT state, user_id, expires_at, consumed FROM oauth_flows WHERE otc_hash = $1",
      [sha256(rawOtc)]
    );
    const flow = rows[0];
    if (!flow || flow.consumed || !flow.user_id || Number(flow.expires_at) <= Date.now()) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "兑换码无效或已使用，请重新登录");
    }
    await this.db.query("UPDATE oauth_flows SET consumed = TRUE WHERE state = $1", [flow.state]);
    const user = await this.mustFindUserById(flow.user_id);
    await this.db.query("UPDATE users SET last_login_at = $1 WHERE id = $2", [Date.now(), user.id]);
    return this.issueSession(user, deviceName ?? "OAuth 登录");
  }

  private async fetchGithubIdentity(code: string, redirectUri: string): Promise<{ providerUserId: string; email: string; name: string }> {
    const conf = relayConfig.oauth.github;
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: conf.clientId, client_secret: conf.clientSecret, code, redirect_uri: redirectUri })
    });
    const tokenJson = (await tokenRes.json()) as { access_token?: string; error_description?: string };
    if (!tokenJson.access_token) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, `GitHub 授权失败: ${tokenJson.error_description ?? "无 access_token"}`);
    }
    const headers = { Authorization: `Bearer ${tokenJson.access_token}`, "User-Agent": "myagent-cloud-relay" };
    const userRes = await fetch("https://api.github.com/user", { headers });
    const ghUser = (await userRes.json()) as { id: number; login: string; name?: string; email?: string };
    let email = ghUser.email ?? "";
    if (!email) {
      const emailsRes = await fetch("https://api.github.com/user/emails", { headers });
      const emails = (await emailsRes.json()) as { email: string; primary: boolean; verified: boolean }[];
      email = emails.find((e) => e.primary && e.verified)?.email ?? emails.find((e) => e.verified)?.email ?? "";
    }
    if (!email) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "GitHub 账号未提供已验证邮箱，无法注册");
    }
    return { providerUserId: String(ghUser.id), email: email.toLowerCase(), name: ghUser.name || ghUser.login };
  }

  private async fetchGoogleIdentity(code: string, redirectUri: string): Promise<{ providerUserId: string; email: string; name: string }> {
    const conf = relayConfig.oauth.google;
    const body = new URLSearchParams({
      code,
      client_id: conf.clientId,
      client_secret: conf.clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code"
    });
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body
    });
    const tokenJson = (await tokenRes.json()) as { access_token?: string; error_description?: string };
    if (!tokenJson.access_token) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, `Google 授权失败: ${tokenJson.error_description ?? "无 access_token"}`);
    }
    const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` }
    });
    const info = (await infoRes.json()) as { sub: string; email?: string; email_verified?: boolean; name?: string };
    if (!info.email || !info.email_verified) {
      throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 400, "Google 账号未提供已验证邮箱，无法注册");
    }
    return { providerUserId: info.sub, email: info.email.toLowerCase(), name: info.name || info.email.split("@")[0] };
  }

  private async findOrCreateOAuthUser(
    provider: CloudOAuthProvider,
    identity: { providerUserId: string; email: string; name: string }
  ): Promise<UserRow> {
    const bound = await this.db.query<{ user_id: string }>(
      "SELECT user_id FROM oauth_accounts WHERE provider = $1 AND provider_user_id = $2",
      [provider, identity.providerUserId]
    );
    if (bound[0]) return this.mustFindUserById(bound[0].user_id);

    // 同邮箱已有账号：直接绑定（邮箱已由提供商验证）；否则创建免密新账号
    let user = await this.findUserByEmail(identity.email);
    if (!user) {
      const id = randomId("usr");
      await this.db.query(
        "INSERT INTO users (id, email, email_verified, display_name, created_at) VALUES ($1, $2, TRUE, $3, $4)",
        [id, identity.email, identity.name, Date.now()]
      );
      user = await this.mustFindUserById(id);
    } else if (!user.email_verified) {
      await this.db.query("UPDATE users SET email_verified = TRUE WHERE id = $1", [user.id]);
      user = await this.mustFindUserById(user.id);
    }
    await this.db.query(
      "INSERT INTO oauth_accounts (provider, provider_user_id, user_id, email, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (provider, provider_user_id) DO NOTHING",
      [provider, identity.providerUserId, user.id, identity.email, Date.now()]
    );
    return user;
  }

  // ---------- 内部查询 ----------

  private async findUserByEmail(email: string): Promise<UserRow | null> {
    const rows = await this.db.query<UserRow>("SELECT * FROM users WHERE email = $1", [email]);
    return rows[0] ?? null;
  }

  private async findUserByPhone(phone: string): Promise<UserRow | null> {
    const rows = await this.db.query<UserRow>("SELECT * FROM users WHERE phone = $1", [phone]);
    return rows[0] ?? null;
  }

  private async mustFindUserByEmail(email: string): Promise<UserRow> {
    const user = await this.findUserByEmail(email);
    if (!user) throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 404, "用户不存在");
    return user;
  }

  private async mustFindUserById(id: string): Promise<UserRow> {
    const rows = await this.db.query<UserRow>("SELECT * FROM users WHERE id = $1", [id]);
    if (!rows[0]) throw new CloudApiError(CLOUD_ERRORS.UNAUTHORIZED, 404, "用户不存在");
    return rows[0];
  }
}