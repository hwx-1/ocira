import fs from "node:fs";
import path from "node:path";
import { CloudSessionSchema, type CloudSession } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";

/**
 * 云端账号会话（一个账号通三端）：桌面端登录后把会话交给本机引擎，
 * 引擎据此直连云网关（/v1/ai/*）使用官方模型，无需任何「设备接入」凭证。
 * 会话落 ~/.myagent/cloud-session.json（0600），accessToken 临期自动静默续期。
 */

const SESSION_FILE = path.join(daemonConfig.homeDir, "cloud-session.json");
/** 提前续期窗口：避免请求发出瞬间 token 刚好过期 */
const REFRESH_SKEW_MS = 60_000;

interface StoredSession {
  cloudUrl: string;
  session: CloudSession;
}

export interface CloudSessionStatus {
  linked: boolean;
  cloudUrl: string;
  userId?: string;
  email?: string;
  phone?: string | null;
  displayName?: string;
  accessExpiresAt?: number;
}

export class CloudSessionStore {
  private stored: StoredSession | null;
  private refreshing: { owner: StoredSession; promise: Promise<string | null> } | null = null;

  constructor() {
    this.stored = this.read();
  }

  private read(): StoredSession | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")) as { cloudUrl?: unknown; session?: unknown };
      const cloudUrl = typeof parsed.cloudUrl === "string" ? parsed.cloudUrl.trim().replace(/\/+$/, "") : "";
      if (!cloudUrl) return null;
      return { cloudUrl, session: CloudSessionSchema.parse(parsed.session) };
    } catch {
      return null;
    }
  }

  private write(next: StoredSession | null) {
    this.stored = next;
    try {
      if (!next) {
        fs.rmSync(SESSION_FILE, { force: true });
        return;
      }
      fs.writeFileSync(SESSION_FILE, JSON.stringify(next), { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      console.error(`[CloudSession] 会话落盘失败: ${String(err)}`);
    }
  }

  /** 桌面端登录 / 续期后同步会话；session 缺省表示退出云账号 */
  public set(cloudUrl: string, rawSession: unknown): CloudSessionStatus {
    if (rawSession === null || rawSession === undefined) {
      this.write(null);
      return this.status();
    }
    const url = cloudUrl.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(url)) throw new Error("cloudUrl 必须是 http(s) 地址");
    this.write({ cloudUrl: url, session: CloudSessionSchema.parse(rawSession) });
    return this.status();
  }

  public status(): CloudSessionStatus {
    if (!this.stored) return { linked: false, cloudUrl: "" };
    const { cloudUrl, session } = this.stored;
    return {
      linked: true,
      cloudUrl,
      userId: session.user.id,
      email: session.user.email,
      phone: session.user.phone ?? null,
      displayName: session.user.displayName,
      accessExpiresAt: session.accessExpiresAt
    };
  }

  public getCloudUrl(): string {
    return this.stored?.cloudUrl ?? "";
  }

  /** 取可用 accessToken（临期自动续期）；未登录或续期失败返回 null */
  public async getAccessToken(): Promise<string | null> {
    const stored = this.stored;
    if (!stored) return null;
    if (stored.session.accessExpiresAt - REFRESH_SKEW_MS > Date.now()) return stored.session.accessToken;
    if (this.refreshing?.owner === stored) return this.refreshing.promise;
    const promise = this.refresh(stored).finally(() => {
      if (this.refreshing?.owner === stored) this.refreshing = null;
    });
    this.refreshing = { owner: stored, promise };
    return promise;
  }

  private async refresh(stored: StoredSession): Promise<string | null> {
    try {
      const res = await fetch(`${stored.cloudUrl}/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: stored.session.refreshToken }),
        signal: AbortSignal.timeout(15_000)
      });
      if (this.stored !== stored) return null;
      if (!res.ok) {
        // 只有凭证本身失效（401/403）才清会话；网络抖动 / 5xx 保留，下次再试
        if (res.status === 401 || res.status === 403) {
          console.error(`[CloudSession] 会话已失效（HTTP ${res.status}），已清除本地云会话`);
          this.write(null);
        } else {
          console.error(`[CloudSession] 会话续期暂时失败（HTTP ${res.status}），保留本地云会话`);
        }
        return null;
      }
      const session = CloudSessionSchema.parse(await res.json());
      if (this.stored !== stored || session.user.id !== stored.session.user.id) return null;
      this.write({ cloudUrl: stored.cloudUrl, session });
      return session.accessToken;
    } catch (err) {
      console.error(`[CloudSession] 会话续期请求失败，保留本地云会话: ${String(err)}`);
      return null;
    }
  }
}

export const cloudSession = new CloudSessionStore();
