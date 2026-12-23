import { createHmac, randomUUID } from "node:crypto";
import { relayConfig } from "../config.js";

/**
 * 短信验证码发送通道（优先级从高到低）：
 * 1. 阿里云短信（Dysmsapi SendSms，零外部 SDK，HMAC-SHA1 标准 POP 签名）；
 * 2. 通用 HTTP Webhook（SMS_WEBHOOK_URL，支持任意第三方或自建网关）；
 * 3. 控制台打印：开发模式，零配置即可完整跑通手机号注册/登录流程。
 */

export type SmsPurpose = "login" | "register";

export class SmsNotConfiguredError extends Error {
  constructor(message = "短信验证码通道未配置：请配置 SMS_ALIYUN_* 或 SMS_WEBHOOK_URL") {
    super(message);
    this.name = "SmsNotConfiguredError";
  }
}

/** RFC3986 百分比编码（阿里云 POP 签名规范要求） */
export function percentEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/!/g, "%21")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/\*/g, "%2A");
}

/** 将 E.164 手机号转换为阿里云 SendSms 期望格式（中国大陆去 +86，国际号码去 + 号改 00 前缀） */
export function formatAliyunPhoneNumber(e164Phone: string): string {
  if (e164Phone.startsWith("+86")) return e164Phone.slice(3);
  if (e164Phone.startsWith("+")) return `00${e164Phone.slice(1)}`;
  return e164Phone;
}

/** 构造阿里云 Dysmsapi SendSms 签名参数（纯函数，便于单测验证） */
export function buildAliyunSendSmsParams(input: {
  accessKeyId: string;
  accessKeySecret: string;
  signName: string;
  templateCode: string;
  regionId: string;
  phoneNumber: string;
  code: string;
  timestamp?: string;
  nonce?: string;
}): URLSearchParams {
  const params: Record<string, string> = {
    AccessKeyId: input.accessKeyId,
    Action: "SendSms",
    Format: "JSON",
    PhoneNumbers: formatAliyunPhoneNumber(input.phoneNumber),
    RegionId: input.regionId || "cn-hangzhou",
    SignName: input.signName,
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: input.nonce ?? randomUUID(),
    SignatureVersion: "1.0",
    TemplateCode: input.templateCode,
    TemplateParam: JSON.stringify({ code: input.code }),
    Timestamp: input.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    Version: "2017-05-25"
  };

  const sortedKeys = Object.keys(params).sort();
  const canonicalizedQuery = sortedKeys.map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`).join("&");
  const stringToSign = `POST&${percentEncode("/")}&${percentEncode(canonicalizedQuery)}`;
  const signature = createHmac("sha1", `${input.accessKeySecret}&`).update(stringToSign).digest("base64");

  const body = new URLSearchParams();
  body.set("Signature", signature);
  for (const key of sortedKeys) body.set(key, params[key]);
  return body;
}

export function isAliyunSmsConfigured(): boolean {
  const { accessKeyId, accessKeySecret, signName, templateCode } = relayConfig.sms.aliyun;
  return Boolean(accessKeyId && accessKeySecret && signName && templateCode);
}

export function isWebhookSmsConfigured(): boolean {
  return Boolean(relayConfig.sms.webhook.url);
}

export async function sendVerificationSms(phone: string, code: string, purpose: SmsPurpose = "login"): Promise<void> {
  const action = purpose === "register" ? "注册" : "登录";
  const text = `【Ocira】你正在进行${action}验证，验证码是 ${code}，10 分钟内有效。请勿泄露给他人。`;

  if (isAliyunSmsConfigured()) {
    const { accessKeyId, accessKeySecret, signName, templateCode, endpoint, regionId } = relayConfig.sms.aliyun;
    const body = buildAliyunSendSmsParams({
      accessKeyId,
      accessKeySecret,
      signName,
      templateCode,
      regionId,
      phoneNumber: phone,
      code
    });
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000)
    });
    const json = (await res.json().catch(() => ({}))) as { Code?: string; Message?: string };
    if (!res.ok || json.Code !== "OK") {
      throw new Error(`阿里云短信发送失败（${json.Code ?? res.status}）: ${json.Message ?? "请检查短信配置"}`);
    }
    return;
  }

  if (isWebhookSmsConfigured()) {
    const { url, token } = relayConfig.sms.webhook;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({
        phone,
        code,
        purpose,
        text,
        ttlMinutes: Math.max(1, Math.round(relayConfig.phoneCodeTtlMs / 60_000))
      }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`短信 Webhook 发送失败（${res.status}）: ${detail.slice(0, 200)}`);
    }
    return;
  }

  if (process.env.NODE_ENV === "production") {
    throw new SmsNotConfiguredError();
  }
  console.log(`[CloudRelay][DEV] 短信${action}验证码 → ${phone}: ${code}（10 分钟内有效）`);
}
