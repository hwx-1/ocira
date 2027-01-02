import { createHash, randomBytes } from "node:crypto";
import { relayConfig } from "../config.js";

export type McpBrokerProviderId = "github" | "slack" | "asana" | "feishu" | "figma";

interface PendingBrokerFlow {
  provider: McpBrokerProviderId;
  state: string;
  codeVerifier?: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "completed" | "failed";
  error?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresIn?: number;
  accountLabel?: string;
}

const FLOW_TTL_MS = 5 * 60_000;
const COMPLETED_GRACE_MS = 120_000;

/**
 * Stateless-memory OAuth Broker for non-DCR MCP providers (GitHub, Slack, Asana, Feishu).
 * Third-party provider tokens are NEVER written to disk or database on cloud-relay:
 * they live in RAM for <= 120s and are deleted immediately on the single desktop poll.
 */
export class McpOAuthBroker {
  private readonly flows = new Map<string, PendingBrokerFlow>();
  private readonly stateIndex = new Map<string, string>();

  private prune() {
    const now = Date.now();
    for (const [flowId, flow] of this.flows) {
      if (now >= flow.expiresAt) {
        this.flows.delete(flowId);
        this.stateIndex.delete(flow.state);
      }
    }
  }

  private providerConfig(provider: McpBrokerProviderId) {
    return relayConfig.mcpOAuth[provider];
  }

  public listProviders() {
    const ids: McpBrokerProviderId[] = ["github", "slack", "asana", "feishu", "figma"];
    return ids.map((id) => {
      const cfg = this.providerConfig(id);
      const configured = Boolean(cfg.clientId && cfg.clientSecret);
      return {
        id,
        configured,
        ...(id === "github" && cfg.clientId ? { supportsDeviceFlow: true, clientId: cfg.clientId } : {})
      };
    });
  }

  public startFlow(providerRaw: string, publicUrl: string): { flowId: string; authorizeUrl: string; expiresIn: number } {
    this.prune();
    if (!["github", "slack", "asana", "feishu", "figma"].includes(providerRaw)) {
      throw new Error("不支持的 MCP OAuth 提供方");
    }
    const provider = providerRaw as McpBrokerProviderId;
    const cfg = this.providerConfig(provider);
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new Error(`服务端尚未配置 ${provider} MCP OAuth 应用`);
    }
    const flowId = randomBytes(20).toString("base64url");
    const state = randomBytes(20).toString("base64url");
    const redirectUri = `${publicUrl.replace(/\/+$/, "")}/v1/mcp-oauth/${provider}/callback`;

    let authorizeUrl: string;
    let codeVerifier: string | undefined;
    if (provider === "github") {
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        state,
        scope: "repo read:org read:user workflow"
      });
      authorizeUrl = `https://github.com/login/oauth/authorize?${params.toString()}`;
    } else if (provider === "slack") {
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        state,
        user_scope: "channels:read,channels:history,groups:read,im:read,search:read,users:read"
      });
      authorizeUrl = `https://slack.com/oauth/v2/authorize?${params.toString()}`;
    } else if (provider === "asana") {
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        state
      });
      authorizeUrl = `https://app.asana.com/-/oauth_authorize?${params.toString()}`;
    } else if (provider === "figma") {
      codeVerifier = randomBytes(32).toString("base64url");
      const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "mcp:connect",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state
      });
      authorizeUrl = `https://www.figma.com/oauth/mcp?${params.toString()}`;
    } else {
      const params = new URLSearchParams({
        app_id: cfg.clientId,
        redirect_uri: redirectUri,
        state
      });
      authorizeUrl = `https://open.feishu.cn/open-apis/authen/v1/authorize?${params.toString()}`;
    }

    const now = Date.now();
    this.flows.set(flowId, {
      provider,
      state,
      ...(codeVerifier ? { codeVerifier } : {}),
      createdAt: now,
      expiresAt: now + FLOW_TTL_MS,
      status: "pending"
    });
    this.stateIndex.set(state, flowId);
    return { flowId, authorizeUrl, expiresIn: Math.floor(FLOW_TTL_MS / 1000) };
  }

  public async completeCallback(providerRaw: string, code: string, state: string, publicUrl: string): Promise<{ ok: boolean; message: string }> {
    this.prune();
    const flowId = this.stateIndex.get(state);
    if (!flowId) return { ok: false, message: "授权会话已过期或无效，请在 Ocira 中重新发起授权。" };
    const flow = this.flows.get(flowId);
    this.stateIndex.delete(state);
    if (!flow || flow.provider !== providerRaw) {
      return { ok: false, message: "授权提供方不匹配，请重新发起授权。" };
    }
    if (!code.trim()) {
      flow.status = "failed";
      flow.error = "未收到授权码";
      flow.expiresAt = Date.now() + COMPLETED_GRACE_MS;
      return { ok: false, message: "授权被取消或未返回授权码。" };
    }

    const cfg = this.providerConfig(flow.provider);
    const redirectUri = `${publicUrl.replace(/\/+$/, "")}/v1/mcp-oauth/${flow.provider}/callback`;

    try {
      if (flow.provider === "github") {
        const res = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            code,
            redirect_uri: redirectUri
          })
        });
        const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; error_description?: string };
        if (!res.ok || !data.access_token) throw new Error(data.error_description || "GitHub 令牌交换失败");
        let loginName: string | undefined;
        try {
          const userRes = await fetch("https://api.github.com/user", {
            headers: { Authorization: `Bearer ${data.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "Ocira" }
          });
          if (userRes.ok) {
            const u = (await userRes.json()) as { login?: string };
            if (u.login) loginName = u.login;
          }
        } catch { /* optional */ }
        flow.accessToken = data.access_token;
        flow.refreshToken = data.refresh_token;
        flow.expiresIn = data.expires_in;
        flow.accountLabel = loginName ? `${loginName} (GitHub OAuth)` : "GitHub OAuth";
      } else if (flow.provider === "slack") {
        const res = await fetch("https://slack.com/api/oauth.v2.access", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            code,
            redirect_uri: redirectUri
          })
        });
        const data = (await res.json()) as {
          ok?: boolean;
          error?: string;
          authed_user?: { access_token?: string; refresh_token?: string; expires_in?: number };
          team?: { name?: string };
        };
        const token = data.authed_user?.access_token;
        if (!res.ok || !data.ok || !token) throw new Error(data.error || "Slack 令牌交换失败");
        flow.accessToken = token;
        flow.refreshToken = data.authed_user?.refresh_token;
        flow.expiresIn = data.authed_user?.expires_in;
        flow.accountLabel = data.team?.name ? `${data.team.name} (Slack)` : "Slack OAuth";
      } else if (flow.provider === "asana") {
        const res = await fetch("https://app.asana.com/-/oauth_token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            code,
            redirect_uri: redirectUri
          })
        });
        const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; data?: { name?: string }; error_description?: string };
        if (!res.ok || !data.access_token) throw new Error(data.error_description || "Asana 令牌交换失败");
        flow.accessToken = data.access_token;
        flow.refreshToken = data.refresh_token;
        flow.expiresIn = data.expires_in;
        flow.accountLabel = data.data?.name ? `${data.data.name} (Asana)` : "Asana OAuth";
      } else if (flow.provider === "figma") {
        const body = new URLSearchParams({
          grant_type: "authorization_code",
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code,
          redirect_uri: redirectUri
        });
        if (flow.codeVerifier) body.set("code_verifier", flow.codeVerifier);
        const res = await fetch("https://api.figma.com/v1/oauth/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body
        });
        const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; error_description?: string; message?: string };
        if (!res.ok || !data.access_token) throw new Error(data.error_description || data.message || "Figma 令牌交换失败");
        flow.accessToken = data.access_token;
        flow.refreshToken = data.refresh_token;
        flow.expiresIn = data.expires_in;
        flow.accountLabel = "Figma OAuth";
      } else {
        const res = await fetch("https://open.feishu.cn/open-apis/authen/v2/oauth/token", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            grant_type: "authorization_code",
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            code,
            redirect_uri: redirectUri
          })
        });
        const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; error_description?: string };
        if (!res.ok || !data.access_token) throw new Error(data.error_description || "飞书令牌交换失败");
        flow.accessToken = data.access_token;
        flow.refreshToken = data.refresh_token;
        flow.expiresIn = data.expires_in;
        flow.accountLabel = "飞书 OAuth";
      }

      flow.status = "completed";
      flow.expiresAt = Date.now() + COMPLETED_GRACE_MS;
      return { ok: true, message: "授权成功，正在返回 Ocira（可安全关闭此页面）。" };
    } catch (err) {
      flow.status = "failed";
      flow.error = err instanceof Error ? err.message : String(err);
      flow.expiresAt = Date.now() + COMPLETED_GRACE_MS;
      return { ok: false, message: flow.error };
    }
  }

  /** Single-consume poll: immediately deletes credentials from relay RAM once delivered. */
  public pollFlow(flowId: string) {
    this.prune();
    const flow = this.flows.get(flowId);
    if (!flow) return { status: "expired" as const, error: "授权会话已过期" };
    if (flow.status === "pending") return { status: "pending" as const };
    this.flows.delete(flowId);
    if (flow.status === "failed") {
      return { status: "failed" as const, error: flow.error || "授权失败" };
    }
    return {
      status: "completed" as const,
      accessToken: flow.accessToken,
      ...(flow.refreshToken ? { refreshToken: flow.refreshToken } : {}),
      ...(flow.expiresIn ? { expiresIn: flow.expiresIn } : {}),
      ...(flow.accountLabel ? { accountLabel: flow.accountLabel } : {})
    };
  }
}
