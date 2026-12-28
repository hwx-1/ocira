import type { CloudSessionStatus } from "./cloud-session.js";
import { hostFetch, type HostRequest } from "./host-http.js";

export interface CloudAuthority {
  status(): CloudSessionStatus;
  sessionSignal?(): AbortSignal;
  getAccessToken(rejected?: string): Promise<string | null>;
}

/** Capture origin, account and login generation together before any await. A
 * refresh preserves this identity. Even a new login by the same user does not. */
export class CloudRelay {
  readonly owner: CloudSessionStatus;
  private readonly lifetime?: AbortSignal;

  constructor(private readonly auth: CloudAuthority, private readonly send = hostFetch) {
    this.owner = auth.status();
    this.lifetime = auth.sessionSignal?.();
  }

  current() {
    const now = this.auth.status();
    return !this.lifetime?.aborted && !!this.owner.linked && !!this.owner.userId && now.linked &&
      this.owner.userId === now.userId && this.owner.cloudUrl === now.cloudUrl && this.owner.sessionId === now.sessionId;
  }

  check() {
    if (!this.current()) {
      const now = this.auth.status();
      throw new Error(now.linked ? "云账号或中继已切换" : "云账号未登录或会话已失效，请重新登录");
    }
  }

  async request(path: string, init: HostRequest = {}, retryUnauthorized = (init.method ?? "GET") === "GET") {
    this.check();
    const base = this.owner.cloudUrl.replace(/\/+$/, "");
    const url = new URL(base + path);
    if (!path.startsWith("/v1/") || url.hash || url.origin !== new URL(base).origin ||
        !url.href.startsWith(base + "/v1/") || url.href !== base + path) {
      throw new Error("云中继请求路径非法");
    }
    const signal = this.lifetime && init.signal ? AbortSignal.any([this.lifetime, init.signal]) :
      this.lifetime ?? init.signal;
    const headers = new Headers(init.headers);
    headers.delete("authorization");
    let rejected: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const accessToken = await this.auth.getAccessToken(rejected);
      this.check();
      signal?.throwIfAborted();
      if (!accessToken) throw new Error(this.auth.status().issue ?? "云账号续期暂不可用，请稍后重试");
      // Never submit the same rejected credential a second time.
      if (rejected === accessToken) return new Response(null, { status: 401 });
      const response = await this.send(url.href, { ...init, signal, redirect: "error", headers: {
        ...Object.fromEntries(headers), Authorization: "Bearer " + accessToken
      } });
      if (!this.current()) {
        await response.body?.cancel().catch(() => undefined);
        this.check();
      }
      if (response.status !== 401 || !retryUnauthorized || rejected !== undefined) return response;
      // Only a definitive rejection of a read or idempotent sync can be replayed.
      // Never retry timeouts, generation, billing or session writes.
      await response.body?.cancel().catch(() => undefined);
      this.check();
      rejected = accessToken;
    }
  }

  async json(response: Response): Promise<unknown> {
    const data: unknown = await response.json();
    this.check();
    return data;
  }
}
