/**
 * 生产就绪检查（preflight）：上线前跑一遍，缺什么一目了然。
 * 用法：pnpm --filter @myagent/cloud-relay check:prod
 * 检查项：
 *   [必须] DATABASE_URL / AUTH_JWT_SECRET / CLOUD_RELAY_PUBLIC_URL(https) / WEB_APP_URL
 *   [必须] 数据库连通 + 迁移可执行
 *   [警告] Resend 发信、GitHub/Google OAuth（缺省则对应功能降级）
 */
import postgres from "postgres";

let failures = 0;
let warnings = 0;

function ok(label, detail = "") {
  console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ""}`);
}
function warn(label, detail) {
  warnings++;
  console.log(`  ⚠️  ${label} — ${detail}`);
}
function fail(label, detail) {
  failures++;
  console.log(`  ❌ ${label} — ${detail}`);
}

const env = process.env;

console.log("▶ 必须项");

// DATABASE_URL
if (!env.DATABASE_URL) {
  fail("DATABASE_URL", "未配置：生产必须指向 Supabase / 自建 Postgres（缺省会落本地 PGlite，数据不持久于云端）");
} else if (!/^postgres(ql)?:\/\//.test(env.DATABASE_URL)) {
  fail("DATABASE_URL", "格式应为 postgresql://user:pass@host:port/db");
} else {
  ok("DATABASE_URL", env.DATABASE_URL.replace(/:\/\/([^:]+):[^@]+@/, "://$1:***@"));
}

// AUTH_JWT_SECRET
if (!env.AUTH_JWT_SECRET) {
  fail("AUTH_JWT_SECRET", "未配置：生产必须显式注入（openssl rand -hex 48 生成），否则重启换密钥导致全员掉线");
} else if (env.AUTH_JWT_SECRET.length < 64) {
  fail("AUTH_JWT_SECRET", `长度 ${env.AUTH_JWT_SECRET.length} 不足 64 字符，强度不够`);
} else {
  ok("AUTH_JWT_SECRET", `${env.AUTH_JWT_SECRET.length} 字符`);
}

// PUBLIC URL
if (!env.CLOUD_RELAY_PUBLIC_URL) {
  fail("CLOUD_RELAY_PUBLIC_URL", "未配置：OAuth redirect_uri 依赖它");
} else if (!env.CLOUD_RELAY_PUBLIC_URL.startsWith("https://")) {
  fail("CLOUD_RELAY_PUBLIC_URL", "生产必须为 https 域名（OAuth 与凭证安全要求）");
} else {
  ok("CLOUD_RELAY_PUBLIC_URL", env.CLOUD_RELAY_PUBLIC_URL);
}

// WEB APP URL
if (!env.WEB_APP_URL) {
  fail("WEB_APP_URL", "未配置：OAuth 回跳与 CORS 白名单依赖它");
} else if (!env.WEB_APP_URL.startsWith("https://")) {
  warn("WEB_APP_URL", "非 https，生产建议启用 TLS");
} else {
  ok("WEB_APP_URL", env.WEB_APP_URL);
}

// 数据库连通 + 迁移
if (env.DATABASE_URL && /^postgres(ql)?:\/\//.test(env.DATABASE_URL)) {
  const sql = postgres(env.DATABASE_URL, { prepare: false, max: 1, connect_timeout: 10 });
  try {
    await sql.unsafe("SELECT 1");
    ok("数据库连通");
    const tables = await sql.unsafe(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('users','auth_sessions','oauth_accounts','email_codes','oauth_flows','schema_migrations')"
    );
    if (tables.length >= 6) {
      ok("核心数据表齐全", `${tables.length}/6`);
    } else {
      warn("核心数据表", `仅 ${tables.length}/6 张已建（服务首次启动会自动执行迁移，或手动执行 migrations/001_init.sql）`);
    }
  } catch (err) {
    fail("数据库连通", String(err.message ?? err).slice(0, 200));
  } finally {
    await sql.end().catch(() => undefined);
  }
}

console.log("▶ 可选项（缺省则对应功能降级）");

if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) ok("SMTP 发信", `${env.SMTP_USER} @ ${env.SMTP_HOST}:${env.SMTP_PORT || 465}`);
else if (env.RESEND_API_KEY) ok("Resend 发信", env.EMAIL_FROM ? `发件人 ${env.EMAIL_FROM}` : "建议同时配置 EMAIL_FROM");
else warn("邮箱发信通道", "SMTP 与 Resend 均未配置：验证码将打印到服务端控制台，生产用户无法收到邮件！");

if (env.SMS_ALIYUN_ACCESS_KEY_ID && env.SMS_ALIYUN_ACCESS_KEY_SECRET && env.SMS_ALIYUN_SIGN_NAME && env.SMS_ALIYUN_TEMPLATE_CODE) {
  ok("阿里云短信", `签名 ${env.SMS_ALIYUN_SIGN_NAME} / 模板 ${env.SMS_ALIYUN_TEMPLATE_CODE}`);
} else if (env.SMS_WEBHOOK_URL) {
  ok("短信 Webhook", env.SMS_WEBHOOK_URL);
} else {
  warn("短信发信通道", "阿里云短信与 Webhook 均未配置：开发模式打印控制台，生产环境手机号验证码会报错");
}

if (env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET) ok("GitHub OAuth");
else warn("GitHub OAuth", "未配置：账号页 GitHub 登录按钮将提示未开通");

if (env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET) ok("Google OAuth");
else warn("Google OAuth", "未配置：账号页 Google 登录按钮将提示未开通");

console.log("");
if (failures > 0) {
  console.log(`❌ 未就绪：${failures} 项必须项缺失，${warnings} 项警告。补齐后重跑本检查。`);
  process.exit(1);
}
console.log(`🎉 必须项全部就绪${warnings > 0 ? `（${warnings} 项可选功能未开通，不影响核心链路）` : ""}，可以部署。`);