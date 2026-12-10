import fs from "node:fs";
import path from "node:path";
import { daemonConfig } from "../config.js";

/**
 * 远控推送（Expo Push Service）：
 * - 手机端把 Expo Push Token 通过 notifications.registerPush 注册到宿主（按配对存）；
 * - 宿主在「待审批 / 任务结束」且该配对的手机不在线时直接推一次，app 在线时由手机自己弹本地通知；
 * - 收到 DeviceNotRegistered 时丢弃该 token，避免重复推送失败。
 */

const STORE_FILE = path.join(daemonConfig.homeDir, "remote-push.json");
const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

interface PushEntry {
  token: string;
  platform: string;
  clientName?: string;
  updatedAt: number;
}

interface PushStore {
  tokens: Record<string, PushEntry>;
}

export interface PushMessage {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

class PushManager {
  private store: PushStore;

  constructor() {
    this.store = this.read();
  }

  private read(): PushStore {
    try {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8")) as Partial<PushStore>;
      return { tokens: parsed.tokens && typeof parsed.tokens === "object" ? parsed.tokens : {} };
    } catch {
      return { tokens: {} };
    }
  }

  private write(): void {
    try {
      fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
      fs.writeFileSync(STORE_FILE, JSON.stringify(this.store, null, 2), { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      console.warn(`[Push] 推送凭证落盘失败: ${String(err)}`);
    }
  }

  public register(pairingId: string, entry: { token: string; platform: string; clientName?: string }): void {
    if (!entry.token) return;
    this.store.tokens[pairingId] = { ...entry, updatedAt: Date.now() };
    this.write();
  }

  public unregister(pairingId: string): boolean {
    if (!this.store.tokens[pairingId]) return false;
    delete this.store.tokens[pairingId];
    this.write();
    return true;
  }

  public tokenOf(pairingId: string): string | null {
    return this.store.tokens[pairingId]?.token ?? null;
  }

  public async send(pairingId: string, message: PushMessage): Promise<boolean> {
    const entry = this.store.tokens[pairingId];
    if (!entry) return false;
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          to: entry.token,
          title: message.title,
          body: message.body,
          data: message.data ?? {},
          sound: "default"
        }),
        signal: AbortSignal.timeout(10_000)
      });
      const json = (await res.json().catch(() => ({}))) as {
        data?: { status?: string; message?: string; details?: { error?: string } };
      };
      if (json.data?.status === "error") {
        const code = json.data.details?.error ?? "unknown";
        if (code === "DeviceNotRegistered") {
          delete this.store.tokens[pairingId];
          this.write();
        }
        console.warn(`[Push] 推送失败（配对 ${pairingId}）：${code} ${json.data.message ?? ""}`);
        return false;
      }
      return res.ok;
    } catch (err) {
      console.warn(`[Push] 推送请求异常（配对 ${pairingId}）：${String(err)}`);
      return false;
    }
  }
}

export const pushManager = new PushManager();
