import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

/**
 * 云服务（账号 + 计费 + AI 云网关）配置。
 * - 生产：DATABASE_URL 指向 Supabase Postgres（连接串见 Supabase Dashboard → Connect）；
 * - 开发：不配 DATABASE_URL 时自动使用内嵌 PGlite（真 Postgres 语义，数据落本地目录）。
 */

const homeDir = process.env.CLOUD_RELAY_HOME || path.join(os.homedir(), ".myagent-cloud-relay");
fs.mkdirSync(homeDir, { recursive: true });

/** JWT 签名密钥：生产必须显式注入；开发缺省时生成一次并落盘复用（重启不掉线） */
function resolveJwtSecret(): string {
  if (process.env.AUTH_JWT_SECRET) return process.env.AUTH_JWT_SECRET;
  const secretFile = path.join(homeDir, "jwt-secret");
  if (fs.existsSync(secretFile)) return fs.readFileSync(secretFile, "utf8").trim();
  const secret = randomBytes(48).toString("hex");
  fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  console.log("[CloudRelay] 未配置 AUTH_JWT_SECRET，已生成开发用密钥并落盘（生产环境必须显式注入）");
  return secret;
}

export const relayConfig = {
  host: process.env.CLOUD_RELAY_HOST || "0.0.0.0",
  port: Number(process.env.CLOUD_RELAY_PORT || 9600),
  homeDir,

  /** Supabase / 任意 Postgres 连接串；空则启用本地 PGlite */
  databaseUrl: process.env.DATABASE_URL || "",
  pgliteDir: path.join(homeDir, "pgdata"),

  /** Web 工作台地址：OAuth 回跳与 CORS 白名单基准 */
  webAppUrl: (process.env.WEB_APP_URL || "http://localhost:3000").replace(/\/$/, ""),

  /** 本服务对公网可达的地址（OAuth redirect_uri 拼接基准），生产必配 https 域名 */
  publicUrl: (process.env.CLOUD_RELAY_PUBLIC_URL || `http://localhost:${Number(process.env.CLOUD_RELAY_PORT || 9600)}`).replace(/\/$/, ""),

  jwtSecret: resolveJwtSecret(),
  /** accessToken 有效期（默认 15 分钟），到期由 refreshToken 静默续期 */
  accessTokenTtlMs: Number(process.env.ACCESS_TOKEN_TTL_MS || 15 * 60_000),
  /** refreshToken 有效期（默认 30 天），每次刷新旋转 */
  refreshTokenTtlMs: Number(process.env.REFRESH_TOKEN_TTL_MS || 30 * 24 * 3600_000),
  /** 邮箱 / 手机验证码有效期与试错上限 */
  emailCodeTtlMs: Number(process.env.EMAIL_CODE_TTL_MS || 10 * 60_000),
  emailCodeMaxAttempts: Number(process.env.EMAIL_CODE_MAX_ATTEMPTS || 5),
  phoneCodeTtlMs: Number(process.env.PHONE_CODE_TTL_MS || 10 * 60_000),
  phoneCodeMaxAttempts: Number(process.env.PHONE_CODE_MAX_ATTEMPTS || 5),

  /** 登录 / 注册限流：单 IP 滑动窗口 */
  authRateWindowMs: Number(process.env.AUTH_RATE_WINDOW_MS || 60_000),
  authRateMaxRequests: Number(process.env.AUTH_RATE_MAX_REQUESTS || 20),

  /** 邮件发送优先级：SMTP（现有邮箱授权码）> Resend API > 控制台打印（开发模式） */
  smtp: {
    host: process.env.SMTP_HOST || "",
    port: Number(process.env.SMTP_PORT || 465),
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
    /** 465 默认 true（隐式 TLS）；587 走 STARTTLS 设为 false */
    secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "1" : Number(process.env.SMTP_PORT || 465) === 465
  },
  resendApiKey: process.env.RESEND_API_KEY || "",
  emailFrom: process.env.EMAIL_FROM || (process.env.SMTP_USER ? `MyAgent <${process.env.SMTP_USER}>` : "MyAgent <noreply@myagent.dev>"),

  /** 短信验证码发送优先级：阿里云短信 > 通用 HTTP Webhook > 控制台打印（开发模式） */
  sms: {
    aliyun: {
      accessKeyId: process.env.SMS_ALIYUN_ACCESS_KEY_ID || "",
      accessKeySecret: process.env.SMS_ALIYUN_ACCESS_KEY_SECRET || "",
      signName: process.env.SMS_ALIYUN_SIGN_NAME || "",
      templateCode: process.env.SMS_ALIYUN_TEMPLATE_CODE || "",
      endpoint: (process.env.SMS_ALIYUN_ENDPOINT || "https://dysmsapi.aliyuncs.com/").trim(),
      regionId: (process.env.SMS_ALIYUN_REGION_ID || "cn-hangzhou").trim()
    },
    webhook: {
      url: (process.env.SMS_WEBHOOK_URL || "").trim(),
      token: process.env.SMS_WEBHOOK_TOKEN || ""
    }
  },

  oauth: {
    github: {
      clientId: process.env.GITHUB_OAUTH_CLIENT_ID || "",
      clientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET || ""
    },
    google: {
      clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || ""
    }
  },

  /** 非 DCR MCP 服务端的一键浏览器 OAuth Broker（仅内存短时中转，绝不落库） */
  mcpOAuth: {
    github: {
      clientId: process.env.MCP_GITHUB_OAUTH_CLIENT_ID || process.env.GITHUB_OAUTH_CLIENT_ID || "",
      clientSecret: process.env.MCP_GITHUB_OAUTH_CLIENT_SECRET || process.env.GITHUB_OAUTH_CLIENT_SECRET || ""
    },
    slack: {
      clientId: process.env.MCP_SLACK_OAUTH_CLIENT_ID || process.env.SLACK_OAUTH_CLIENT_ID || "",
      clientSecret: process.env.MCP_SLACK_OAUTH_CLIENT_SECRET || process.env.SLACK_OAUTH_CLIENT_SECRET || ""
    },
    asana: {
      clientId: process.env.MCP_ASANA_OAUTH_CLIENT_ID || process.env.ASANA_OAUTH_CLIENT_ID || "",
      clientSecret: process.env.MCP_ASANA_OAUTH_CLIENT_SECRET || process.env.ASANA_OAUTH_CLIENT_SECRET || ""
    },
    feishu: {
      clientId: process.env.MCP_FEISHU_APP_ID || process.env.FEISHU_OAUTH_APP_ID || "",
      clientSecret: process.env.MCP_FEISHU_APP_SECRET || process.env.FEISHU_OAUTH_APP_SECRET || ""
    },
    figma: {
      clientId: process.env.MCP_FIGMA_OAUTH_CLIENT_ID || process.env.FIGMA_OAUTH_CLIENT_ID || "",
      clientSecret: process.env.MCP_FIGMA_OAUTH_CLIENT_SECRET || process.env.FIGMA_OAUTH_CLIENT_SECRET || ""
    }
  },

  /** 管理端密钥（生成兑换码 / 调账 / 人工完成订单）；空 = 管理端接口全部关闭 */
  adminApiKey: process.env.ADMIN_API_KEY || "",

  /** 是否启用算力点余额校验与扣减（默认关闭 = 全部无限使用；设 MYAGENT_ENFORCE_CREDITS=1 恢复计费） */
  enforceCredits: process.env.MYAGENT_ENFORCE_CREDITS === "1",

  /** 远程操作：一次性配对码有效期（默认 5 分钟）与单个配对码的试错上限 */
  remotePairingTtlMs: Number(process.env.REMOTE_PAIRING_TTL_MS || 5 * 60_000),
  remotePairingMaxAttempts: Number(process.env.REMOTE_PAIRING_MAX_ATTEMPTS || 5),

  /** 更新推送：发布接口令牌（空 = 回退用 ADMIN_API_KEY）与 SSE 心跳周期（毫秒） */
  updatePushToken: process.env.UPDATE_PUSH_TOKEN || "",
  updateHeartbeatMs: Number(process.env.UPDATE_HEARTBEAT_MS || 25_000),

  /** 附件对象存储：默认本地私有目录；生产用 OSS 私有 Bucket（OSS_* 环境变量） */
  objectStore: {
    driver: (process.env.OSS_DRIVER || "local") as "local" | "oss",
    localDir: process.env.OSS_LOCAL_DIR || path.join(homeDir, "objects"),
    region: process.env.OSS_REGION || "",
    endpoint: process.env.OSS_ENDPOINT || "",
    bucket: process.env.OSS_BUCKET || "",
    accessKeyId: process.env.OSS_ACCESS_KEY_ID || "",
    accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET || ""
  }
};

export type RelayConfig = typeof relayConfig;