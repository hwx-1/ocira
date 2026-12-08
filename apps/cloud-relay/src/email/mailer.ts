import { relayConfig } from "../config.js";

/**
 * 邮件发送：配置 RESEND_API_KEY 走 Resend HTTP API（零 SDK 依赖）；
 * 未配置时验证码打印到服务端控制台（开发模式，注册流程可完整跑通）。
 */
export async function sendVerificationEmail(email: string, code: string): Promise<void> {
  if (!relayConfig.resendApiKey) {
    console.log(`[CloudRelay][DEV] 邮箱验证码 → ${email}: ${code}（10 分钟内有效）`);
    return;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${relayConfig.resendApiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: relayConfig.emailFrom,
      to: [email],
      subject: "MyAgent 邮箱验证码",
      text: `你的 MyAgent 验证码是 ${code}，10 分钟内有效。如非本人操作请忽略本邮件。`
    })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`验证码邮件发送失败（${res.status}）: ${body.slice(0, 200)}`);
  }
}