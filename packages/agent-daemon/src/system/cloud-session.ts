import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { CLOUD_ERRORS, CloudSessionSchema, CloudUserProfileSchema, type CloudSession, type CloudSessionStatus } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { hostFetch } from "./host-http.js";
import { restrictPrivatePath } from "./private-files.js";

const REFRESH_SKEW_MS = 60_000;
interface StoredSession {
  cloudUrl: string;
  session: CloudSession;
}

export type { CloudSessionStatus } from "@myagent/protocol-sdk";

/** Stable across token rotation. Never derive a local owner from RPC parameters. */
export function localAccountOwner(status = cloudSession.status()): string {
  return status.linked
    ? createHash("sha256").update(JSON.stringify([status.cloudUrl, status.userId])).digest("hex")
    : "desktop";
}

export function currentMemoryOwner(): string | undefined {
  const status = cloudSession.status();
  if (status.state === "expired" || (status.linked && (!status.userId || !status.cloudUrl))) return;
  return localAccountOwner(status);
}

export function normalizeRelay(value: string) {
  const url = new URL(value.trim());
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.hash || url.search ||
      !(url.protocol === "https:" || local && url.protocol === "http:")) {
    throw new Error("云中继须使用 HTTPS 或回环地址，不能包含用户信息或查询参数");
  }
  return url.href.replace(/\/+$/, "");
}

function parseSession(value: unknown) {
  const session = CloudSessionSchema.parse(value);
  if (!session.user.id.trim() || session.user.id in Object.prototype || !session.accessToken || !session.refreshToken) throw new Error("云账号凭证不完整");
  return session;
}

/** Single owner of a rotating refresh token. Login/logout replaces the binding.
 * Rotation only replaces the token pair, so unrelated in-flight reads survive. */
export class CloudSessionStore {
  private stored: StoredSession | null;
  private readonly observers = new Set<() => () => void>();

  /** Prepare while the old owner is still active. Publish only after durable
   * replacement. Expiration follows the same teardown path as explicit logout. */
  public onTransition(prepare: () => () => void) {
    this.observers.add(prepare);
    return () => this.observers.delete(prepare);
  }
  private sessionId = randomUUID();
  private lifecycle = new AbortController();
  private refreshing?: { owner: StoredSession; promise: Promise<string | null> };
  private issue?: string;
  private blockedUntil = 0;
  private rejected?: string;
  private expired = false;
  private unsaved = false;

  constructor(private readonly file = path.join(daemonConfig.homeDir, "cloud-session.json"),
    private readonly send = hostFetch) {
    this.stored = this.read();
  }

  private read(): StoredSession | null {
    try {
      if (!fs.lstatSync(this.file).isFile()) throw new Error("无法确认本机账号绑定");
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return { cloudUrl: normalizeRelay(raw.cloudUrl), session: parseSession(raw.session) };
    } catch (error) {
      // Missing on first run is the only implicit signed-out state. Avoid
      // switching an unreadable binding into the device-local memory scope.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.expired = true;
      return null;
    }
  }

  private persist(next: StoredSession | null) {
    if (!next) {
      fs.rmSync(this.file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
      restrictPrivatePath(temp);
      fs.renameSync(temp, this.file);
    } finally { fs.rmSync(temp, { force: true }); }
  }

  private replace(next: StoredSession | null, expired = false) {
    const publish = Array.from(this.observers, prepare => prepare());
    this.persist(next);
    const old = this.lifecycle;
    this.lifecycle = new AbortController();
    this.sessionId = randomUUID();
    this.stored = next;
    this.expired = expired;
    this.issue = undefined;
    this.rejected = undefined;
    this.blockedUntil = 0;
    this.unsaved = false;
    old.abort(new Error("云账号会话已切换"));
    for (const notify of publish) notify();
  }

  /** Authenticate the proposed owner before replacing any current binding.
   * A local UI profile is not proof of identity and must never select a vault. */
  public async login(cloudUrl: string, value: unknown): Promise<CloudSessionStatus> {
    const origin = normalizeRelay(cloudUrl);
    const session = parseSession(value);
    const scope = this.lifecycle.signal;
    const user = await (async () => {
      try {
        const response = await this.send(origin + "/v1/auth/me", {
          method: "GET", redirect: "error",
          headers: { Accept: "application/json", Authorization: "Bearer " + session.accessToken },
          signal: AbortSignal.any([scope, AbortSignal.timeout(12_000)])
        });
        if (response.ok) return CloudUserProfileSchema.parse(await response.json());
        await response.body?.cancel();
      } catch {
        scope.throwIfAborted();
      }
      throw new Error("云账号身份核验失败，请检查网络或重新登录");
    })();
    scope.throwIfAborted();
    if (user.id !== session.user.id) throw new Error("云账号身份不匹配，已拒绝切换");
    this.replace({ cloudUrl: origin, session: { ...session, user } });
    return this.status();
  }

  /** Trusted local bootstrap for tests. Renderer sessions always use login(). */
  public set(cloudUrl: string, rawSession: unknown): CloudSessionStatus {
    if (rawSession == null) this.replace(null);
    else this.replace({ cloudUrl: normalizeRelay(cloudUrl), session: parseSession(rawSession) });
    return this.status();
  }

  public async logout(): Promise<void> {
    const old = this.stored;
    this.replace(null);
    if (!old) return;
    // Local sign-out is independent of a disconnected relay. Never include the
    // previous token in a request made using the next account's relay.
    try {
      const response = await this.send(old.cloudUrl + "/v1/auth/logout", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: old.session.refreshToken }), signal: AbortSignal.timeout(8_000)
      });
      await response.body?.cancel();
    } catch { /* already signed out locally */ }
  }

  public status(): CloudSessionStatus {
    if (!this.stored) return { linked: false, cloudUrl: "", sessionId: this.sessionId, state: this.expired ? "expired" : "signed-out" };
    const { cloudUrl, session } = this.stored;
    return {
      linked: true, cloudUrl, sessionId: this.sessionId, userId: session.user.id, user: { ...session.user },
      email: session.user.email, phone: session.user.phone ?? null, displayName: session.user.displayName,
      accessExpiresAt: session.accessExpiresAt,
      state: this.refreshing?.owner === this.stored ? "refreshing" : this.issue ? "retry" : "ready",
      ...(this.issue ? { issue: this.issue } : {})
    };
  }

  public getCloudUrl() { return this.stored?.cloudUrl ?? ""; }
  public sessionSignal(): AbortSignal { return this.lifecycle.signal; }

  /** Requests rejected with 401 pass the token they used. A late 401 cannot
   * rotate an already-renewed session a second time. */
  public async getAccessToken(rejected?: string): Promise<string | null> {
    const stored = this.stored;
    if (!stored) return null;
    if (this.unsaved) {
      try { this.persist(stored); this.unsaved = false; this.issue = undefined; }
      catch { return null; }
    }
    if (rejected === stored.session.accessToken) this.rejected = rejected;
    if (this.rejected !== stored.session.accessToken && stored.session.accessExpiresAt - REFRESH_SKEW_MS > Date.now()) {
      return stored.session.accessToken;
    }
    if (this.refreshing?.owner === stored) return this.refreshing.promise;
    if (Date.now() < this.blockedUntil) return null;
    if (stored.session.refreshExpiresAt <= Date.now()) {
      this.replace(null, true);
      return null;
    }
    const promise = this.refresh(stored).finally(() => {
      if (this.refreshing?.owner === stored) this.refreshing = undefined;
    });
    this.refreshing = { owner: stored, promise };
    return promise;
  }

  private transient(message: string) {
    this.issue = message;
    this.blockedUntil = Date.now() + 5_000;
    return null;
  }

  private async refresh(stored: StoredSession): Promise<string | null> {
    try {
      const res = await this.send(stored.cloudUrl + "/v1/auth/refresh", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: stored.session.refreshToken }),
        signal: AbortSignal.any([AbortSignal.timeout(15_000), this.lifecycle.signal])
      });
      if (this.stored !== stored) return null;
      if (!res.ok) {
        const rejected = res.status === 401 || res.status === 403;
        const result = rejected ? await res.json().catch(() => null) as { error?: { code?: number } } | null : null;
        if (!rejected) await res.body?.cancel().catch(() => undefined);
        if (this.stored !== stored) return null;
        if (result?.error?.code === CLOUD_ERRORS.INVALID_REFRESH_TOKEN || result?.error?.code === CLOUD_ERRORS.UNAUTHORIZED) {
          this.replace(null, true);
          return null;
        }
        return this.transient(`云账号续期暂时失败（HTTP ${res.status}），将自动重试`);
      }
      const value: unknown = await res.json().catch(() => null);
      if (this.stored !== stored) return null;
      const parsed = CloudSessionSchema.safeParse(value);
      if (!parsed.success || !parsed.data.accessToken || !parsed.data.refreshToken ||
          parsed.data.user.id !== stored.session.user.id || parsed.data.accessExpiresAt <= Date.now()) {
        // A 2xx consumes the old pair even if its replacement is unusable.
        this.replace(null, true);
        return null;
      }
      const session = parsed.data;
      // The old refresh token is now consumed. Never reinstate it on an I/O failure.
      this.stored = { cloudUrl: stored.cloudUrl, session };
      this.rejected = undefined;
      this.blockedUntil = 0;
      this.issue = undefined;
      try { this.persist(this.stored); }
      catch {
        this.unsaved = true;
        this.issue = "续期成功但无法安全保存云会话，请检查本机存储";
        return null;
      }
      return session.accessToken;
    } catch {
      if (this.stored !== stored) return null;
      return this.transient("无法连接云中继完成续期，请检查网络或代理，将自动重试");
    }
  }
}

export const cloudSession = new CloudSessionStore();
