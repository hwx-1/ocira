import { constants, createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { daemonConfig } from "../config.js";

/**
 * 远控离线通知只由配对宿主发送；在线时手机自己弹本地通知。
 * Expo 和 HarmonyOS NEXT 的 token、凭据、目标域名互不通用，也不得相互回退。
 */
const STORE_FILE = path.join(daemonConfig.homeDir, "remote-push.json");
const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const NAVIGATION_ID = /^[A-Za-z0-9_-]{1,192}$/;
const EXPO_TOKEN = /^(?:Expo(?:nent)?PushToken\[[A-Za-z0-9_+\-=/]+\]|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

interface PushEntry {
  token: string;
  platform: "ios" | "android" | "web" | "harmony";
  clientName?: string;
  updatedAt: number;
  registrationId?: string;
  projectId?: string;
}

export type PushSubmission = "submitted" | "cancelled" | "transient" | "unknown";

export interface PushMessage {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

type RegistrationResult =
  | { registered: true }
  | { registered: false; reason: "invalid_registration" | "harmony_not_configured" | "storage_failed" };

interface HarmonyCredentials {
  projectId: string;
  keyId: string;
  issuer: string;
  privateKey: KeyObject;
}

// Desktop-only, opt-in at process startup. Never accept a key, endpoint or project ID from RPC.
function harmonyCredentials(env: NodeJS.ProcessEnv): HarmonyCredentials | undefined {
  const file = env.OCIRA_HARMONY_PUSH_SERVICE_ACCOUNT;
  const projectId = env.OCIRA_HARMONY_PUSH_PROJECT_ID;
  if (!projectId || !/^\d{1,40}$/.test(projectId) || !file || !path.isAbsolute(file)) return;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 65536) return;
    const account = JSON.parse(fs.readFileSync(file, "utf8"));
    if (account.project_id !== projectId || typeof account.private_key !== "string" ||
        typeof account.key_id !== "string" || !account.key_id.trim() ||
        typeof account.sub_account !== "string" || !account.sub_account.trim()) return;
    const privateKey = createPrivateKey(account.private_key);
    if (privateKey.asymmetricKeyType !== "rsa" || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return;
    return { projectId, privateKey, keyId: account.key_id, issuer: account.sub_account };
  } catch {
    // 解析、文件与签名异常可能含密钥内容和路径，不写日志或回传给客户端。
    return;
  }
}

// https://developer.huawei.com/consumer/en/doc/HarmonyOS-Guides/push-jwt-token/
function harmonyJwt(account: HarmonyCredentials): string {
  const iat = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "PS256", typ: "JWT", kid: account.keyId });
  const payload = encode({
    iss: account.issuer,
    aud: "https://oauth-login.cloud.huawei.com/oauth2/v3/token",
    iat,
    exp: iat + 3600
  });
  const signingInput = header + "." + payload;
  const signature = sign("sha256", Buffer.from(signingInput), {
    key: account.privateKey,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: constants.RSA_PSS_SALTLEN_DIGEST
  });
  return signingInput + "." + signature.toString("base64url");
}

// https://developer.huawei.com/consumer/en/doc/HarmonyOS-Guides/push-send-alert/
// 只传导航标识，不把审批摘要里的命令、文件路径或其它任务内容发到第三方或锁屏。
function harmonyNotification(message: PushMessage) {
  const { type, taskId, approvalId } = message.data ?? {};
  if (type !== "approval.required" && type !== "plan.review_required" && type !== "task.finished") return;
  const data: Record<string, string> = { type };
  if (typeof taskId === "string" && NAVIGATION_ID.test(taskId)) data.taskId = taskId;
  if (typeof approvalId === "string" && NAVIGATION_ID.test(approvalId)) data.approvalId = approvalId;
  return {
    category: "WORK",
    title: type === "approval.required" ? "需要审批"
      : type === "plan.review_required" ? "等待批准执行计划"
      : message.title === "等待你的回答" ? "等待你的回答" : "任务已结束",
    body: type === "task.finished" ? "请打开 Ocira 查看任务" : "请打开 Ocira 查看并确认",
    clickAction: { actionType: 0, data }
  };
}

function validEntry(entry: Partial<PushEntry>): entry is PushEntry {
  if (!entry || typeof entry.token !== "string" || entry.token.length > 4096) return false;
  if (entry.platform === "harmony") {
    // Push Kit token 长度可变，只做通用输入上限、控制字符及跨厂商检查。
    return /^[\x21-\x7e]+$/.test(entry.token) && !EXPO_TOKEN.test(entry.token) && Boolean(entry.projectId);
  }
  return (entry.platform === "android" || entry.platform === "ios" || entry.platform === "web") && EXPO_TOKEN.test(entry.token);
}

export class PushManager {
  private readonly tokens = new Map<string, PushEntry>();
  private readonly harmony: HarmonyCredentials | undefined;

  constructor(private readonly file = STORE_FILE, env: NodeJS.ProcessEnv = process.env) {
    this.harmony = harmonyCredentials(env);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { tokens?: Record<string, PushEntry> };
      for (const [id, entry] of Object.entries(parsed.tokens ?? {})) {
        if (validEntry(entry)) this.tokens.set(id, entry);
      }
    } catch {
      // 首次启动或旧文件已损坏：下次安全连接时手机会重新注册。
    }
  }

  public get harmonyEnabled(): boolean {
    return Boolean(this.harmony);
  }

  private write(): boolean {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ tokens: Object.fromEntries(this.tokens) }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      return true;
    } catch {
      console.warn("[Push] 推送凭证保存失败");
      return false;
    }
  }

  public register(pairingId: string, params: Record<string, unknown>): RegistrationResult {
    const platform = params.platform === undefined ? "ios" : params.platform;
    const token = params.token;
    if (!pairingId || typeof token !== "string" ||
        (platform !== "ios" && platform !== "android" && platform !== "web" && platform !== "harmony")) {
      return { registered: false, reason: "invalid_registration" };
    }
    if (platform === "harmony" && !this.harmony) return { registered: false, reason: "harmony_not_configured" };
    const entry: PushEntry = {
      platform,
      token,
      clientName: typeof params.clientName === "string" ? params.clientName.slice(0, 128) : undefined,
      updatedAt: Date.now(),
      registrationId: randomUUID(),
      projectId: platform === "harmony" ? this.harmony?.projectId : undefined
    };
    if (!validEntry(entry)) return { registered: false, reason: "invalid_registration" };
    this.tokens.set(pairingId, entry);
    if (this.write()) return { registered: true };
    this.tokens.delete(pairingId);
    return { registered: false, reason: "storage_failed" };
  }

  public unregister(pairingId: string): boolean {
    return this.tokens.delete(pairingId) && this.write();
  }

  public tokenOf(pairingId: string): string | null {
    return this.tokens.get(pairingId)?.token ?? null;
  }

  /** Invalidate old queued destinations even if a revoked phone registers the same token again. */
  public registrationKey(pairingId: string) {
    const entry = this.tokens.get(pairingId);
    if (!entry || !Number.isSafeInteger(entry.updatedAt)) return;
    return { token: entry.token, generation: entry.registrationId ?? entry.updatedAt, platform: entry.platform };
  }

  public async send(pairingId: string, message: PushMessage): Promise<boolean> {
    return await this.submit(pairingId, message) === "submitted";
  }

  /** Do not equate a missing response with a definitive rejection. */
  public async submit(pairingId: string, message: PushMessage): Promise<PushSubmission> {
    const entry = this.tokens.get(pairingId);
    if (!entry) return "cancelled";
    // 网络返回期间可能已换 token，旧凭证失效不能清除新凭证。
    const invalidate = () => {
      if (this.tokens.get(pairingId) === entry) this.unregister(pairingId);
    };
    try {
      if (entry.platform === "harmony") {
        const account = this.harmony;
        const notification = harmonyNotification(message);
        if (!account || account.projectId !== entry.projectId || !notification) return "cancelled";
        const res = await fetch(`https://push-api.cloud.huawei.com/v3/${account.projectId}/messages:send`, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${harmonyJwt(account)}`,
            "push-type": "0"
          },
          body: JSON.stringify({ payload: { notification }, target: { token: [entry.token] } }),
          signal: AbortSignal.timeout(10_000)
        });
        // https://developer.huawei.com/consumer/en/doc/harmonyos-references/push-scenariozed-api-response/
        const result = await res.json() as { code?: string };
        if (result.code === "80300007") { invalidate(); return "cancelled"; }
        return res.ok && result.code === "80000000" ? "submitted" : "unknown";
      }

      const res = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          to: entry.token,
          title: message.title,
          body: message.body,
          data: message.data ?? {},
          sound: "default",
          ...(entry.platform === "android" ? { channelId: "ocira-tasks" } : {})
        }),
        signal: AbortSignal.timeout(10_000)
      });
      type Ticket = { status?: string; details?: { error?: string } };
      const json = await res.json() as { data?: Ticket | Ticket[] };
      const ticket = Array.isArray(json.data) ? json.data[0] : json.data;
      if (ticket?.details?.error === "DeviceNotRegistered") { invalidate(); return "cancelled"; }
      if (ticket?.status === "error" && ticket.details?.error === "MessageRateExceeded") return "transient";
      return res.ok && ticket?.status === "ok" ? "submitted" : "unknown";
    } catch {
      console.warn("[Push] 离线通知发送失败");
      return "unknown";
    }
  }
}

export const pushManager = new PushManager();
