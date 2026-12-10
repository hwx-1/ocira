import nodemailer from "nodemailer";
import { relayConfig } from "../config.js";

/**
 * 邮件发送通道（优先级从高到低）：
 * 1. SMTP：现有邮箱 + 授权码（QQ/163/Gmail 等），零域名配置，商业可用；
 * 2. Resend HTTP API：需验证发信域名，发件人显示自有域名；
 * 3. 控制台打印：开发模式，注册/重置流程可完整跑通。
 */

let smtpTransport: nodemailer.Transporter | null = null;

function getSmtpTransport(): nodemailer.Transporter | null {
  const { host, user, pass, port, secure } = relayConfig.smtp;
  if (!host || !user || !pass) return null;
  if (!smtpTransport) {
    smtpTransport = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user, pass },
      pool: true,
      maxConnections: 2,
      connectionTimeout: 15_000
    });
  }
  return smtpTransport;
}

export async function sendVerificationEmail(email: string, code: string, purpose: "login" | "register" | "reset" = "login"): Promise<void> {
  const action = purpose === "reset" ? "重置密码" : purpose === "register" ? "注册激活" : "登录";
  const subject = `Ocira ${action}验证码`;
  const text = `你正在进行 Ocira ${action}，验证码是 ${code}，10 分钟内有效。如非本人操作请忽略本邮件。`;

  const smtp = getSmtpTransport();
  if (smtp) {
    await smtp.sendMail({ from: relayConfig.emailFrom, to: email, subject, text });
    return;
  }

  if (!relayConfig.resendApiKey) {
    // 生产环境没有任何发信通道时必须报错：否则接口照样返回 sent=true，用户永远等不到验证码
    if (process.env.NODE_ENV === "production") {
      throw new Error("验证码发信通道未配置：请配置 SMTP_HOST/SMTP_USER/SMTP_PASS 或 RESEND_API_KEY");
    }
    console.log(`[CloudRelay][DEV] ${action}验证码 → ${email}: ${code}（10 分钟内有效）`);
    return;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${relayConfig.resendApiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ from: relayConfig.emailFrom, to: [email], subject, text })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`验证码邮件发送失败（${res.status}）: ${body.slice(0, 200)}`);
  }
}