import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { McpEndpointProbeResult } from "@myagent/protocol-sdk";
import { hostFetch } from "../system/host-http.js";
import {
  canonicalMcpUrl,
  clearMcpAccountOAuthTokens,
  clearMcpAuth,
  mcpAuthKey,
  readMcpAuthRecord,
  saveMcpAccountOAuthTokens,
  saveMcpOAuthTokens,
  type StoredMcpOAuthTokens
} from "./oauth-store.js";
import { initializeMcp } from "./protocol.js";

export interface WwwAuthenticateParams {
  resourceMetadata?: string;
  scope?: string;
  authorizationUri?: string;
  error?: string;
}

export interface DiscoveredOAuthMetadata {
  resource?: string;
  scope?: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  deviceAuthorizationEndpoint?: string;
  clientIdMetadataDocumentSupported?: boolean;
  tokenEndpointAuthMethods?: readonly string[];
}

const inflightFlows = new Map<string, Promise<string>>();

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function assertSafeOAuthUrl(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`无效的 OAuth ${label} 地址`);
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`OAuth ${label} 必须使用 HTTPS`);
  }
  if (url.username || url.password) {
    throw new Error(`OAuth ${label} 不能包含内嵌凭据`);
  }
  return url.href;
}

export function parseWwwAuthenticate(header: string | null | undefined): WwwAuthenticateParams {
  if (!header) return {};
  const result: WwwAuthenticateParams = {};
  const pattern = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^\s,]+))/g;
  for (const match of header.matchAll(pattern)) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? "";
    if (key === "resource_metadata") result.resourceMetadata = val;
    else if (key === "scope") result.scope = val;
    else if (key === "authorization_uri") result.authorizationUri = val;
    else if (key === "error") result.error = val;
  }
  return result;
}

function authServerMetadataCandidates(authServer: string): string[] {
  const u = new URL(authServer);
  const p = u.pathname.replace(/\/+$/, "");
  // If the server already handed us a direct .well-known metadata URL (e.g. Figma), try it first.
  if (p.includes("/.well-known/")) {
    return [u.href];
  }
  if (p) {
    // RFC 8414 §3.1 path-inserted discovery (required by Stripe, Atlassian, GitHub, etc.).
    return [
      `${u.origin}/.well-known/oauth-authorization-server${p}`,
      `${u.origin}/.well-known/openid-configuration${p}`,
      `${u.origin}${p}/.well-known/openid-configuration`,
      `${u.origin}/.well-known/oauth-authorization-server`,
      `${u.origin}/.well-known/openid-configuration`
    ];
  }
  return [
    `${u.origin}/.well-known/oauth-authorization-server`,
    `${u.origin}/.well-known/openid-configuration`
  ];
}

async function fetchJsonOrUndefined(url: string, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  try {
    const safeUrl = assertSafeOAuthUrl(url, "元数据");
    const response = await hostFetch(safeUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return undefined;
    }
    const parsed = (await response.json()) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function discoverMcpOAuthMetadata(
  mcpUrl: string,
  wwwAuthenticate: string | null | undefined,
  signal: AbortSignal
): Promise<DiscoveredOAuthMetadata> {
  const parsedMcp = new URL(mcpUrl);
  const challenge = parseWwwAuthenticate(wwwAuthenticate);
  const pathNoTrailing = parsedMcp.pathname.replace(/\/+$/, "");

  // Step 1: RFC 9728 Protected Resource Metadata
  const prmCandidates = [
    ...(challenge.resourceMetadata ? [challenge.resourceMetadata] : []),
    ...(pathNoTrailing ? [`${parsedMcp.origin}/.well-known/oauth-protected-resource${pathNoTrailing}`] : []),
    `${parsedMcp.origin}/.well-known/oauth-protected-resource`
  ];
  let prm: Record<string, unknown> | undefined;
  for (const candidate of prmCandidates) {
    signal.throwIfAborted();
    prm = await fetchJsonOrUndefined(candidate, signal);
    if (prm) break;
  }

  const authServers: string[] = [];
  if (Array.isArray(prm?.authorization_servers)) {
    for (const item of prm.authorization_servers) {
      if (typeof item === "string" && item.trim()) authServers.push(item.trim());
    }
  }
  if (challenge.authorizationUri) authServers.push(challenge.authorizationUri);
  if (!authServers.length) authServers.push(parsedMcp.origin);

  // Step 2: RFC 8414 Authorization Server Metadata (with path-insertion)
  let asm: Record<string, unknown> | undefined;
  for (const server of authServers) {
    for (const candidate of authServerMetadataCandidates(server)) {
      signal.throwIfAborted();
      asm = await fetchJsonOrUndefined(candidate, signal);
      if (asm && typeof asm.authorization_endpoint === "string" && typeof asm.token_endpoint === "string") {
        break;
      }
      asm = undefined;
    }
    if (asm) break;
  }

  if (!asm || typeof asm.authorization_endpoint !== "string" || typeof asm.token_endpoint !== "string") {
    throw new Error("该 MCP 服务未返回标准 OAuth 2.1 授权元数据，请在安全凭证区填写访问令牌（Bearer Token）");
  }

  const scope =
    challenge.scope ||
    (Array.isArray(prm?.scopes_supported)
      ? prm.scopes_supported.filter((s): s is string => typeof s === "string").join(" ")
      : undefined);

  return {
    resource: typeof prm?.resource === "string" ? prm.resource : canonicalMcpUrl(mcpUrl),
    scope: scope || undefined,
    authorizationEndpoint: assertSafeOAuthUrl(asm.authorization_endpoint, "授权端点"),
    tokenEndpoint: assertSafeOAuthUrl(asm.token_endpoint, "令牌端点"),
    registrationEndpoint:
      typeof asm.registration_endpoint === "string"
        ? assertSafeOAuthUrl(asm.registration_endpoint, "动态注册端点")
        : undefined,
    deviceAuthorizationEndpoint:
      typeof asm.device_authorization_endpoint === "string"
        ? assertSafeOAuthUrl(asm.device_authorization_endpoint, "设备码端点")
        : undefined,
    clientIdMetadataDocumentSupported: asm.client_id_metadata_document_supported === true,
    tokenEndpointAuthMethods: Array.isArray(asm.token_endpoint_auth_methods_supported)
      ? asm.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === "string")
      : undefined
  };
}

function resolveCimdClientId(explicit?: string): string | undefined {
  const candidate = (explicit ?? process.env.OCIRA_MCP_CLIENT_METADATA_URL ?? "").trim();
  if (!candidate) return undefined;
  try {
    const u = new URL(candidate);
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
    if ((u.protocol === "https:" || (u.protocol === "http:" && loopback)) && !u.username && !u.password && u.pathname.length > 1) {
      return u.href;
    }
  } catch {
    /* ignore invalid env */
  }
  return undefined;
}

async function parseTokenResponse(response: Response): Promise<Record<string, unknown>> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const text = await response.text();
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(text).entries());
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to urlencoded parse when server omits content-type
    const params = new URLSearchParams(text);
    if (params.has("access_token") || params.has("error")) {
      return Object.fromEntries(params.entries());
    }
  }
  throw new Error("OAuth 令牌服务返回了无法解析的响应");
}

function buildStoredToken(
  tokenData: Record<string, unknown>,
  extra: Pick<StoredMcpOAuthTokens, "clientId" | "clientSecret" | "tokenEndpoint" | "resource" | "redirectUri"> & {
    fallbackRefreshToken?: string;
    fallbackScope?: string;
  }
): StoredMcpOAuthTokens {
  const accessToken = typeof tokenData.access_token === "string" ? tokenData.access_token.trim() : "";
  if (!accessToken) {
    const err = typeof tokenData.error_description === "string"
      ? tokenData.error_description
      : typeof tokenData.error === "string"
        ? tokenData.error
        : "未收到 access_token";
    throw new Error(`OAuth 授权未能获取访问令牌：${err}`);
  }
  const expiresIn = Number(tokenData.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined;
  return {
    accessToken,
    refreshToken:
      typeof tokenData.refresh_token === "string" && tokenData.refresh_token.trim()
        ? tokenData.refresh_token.trim()
        : extra.fallbackRefreshToken,
    tokenType:
      typeof tokenData.token_type === "string" && tokenData.token_type.trim()
        ? tokenData.token_type.trim()
        : "Bearer",
    expiresAt,
    scope:
      typeof tokenData.scope === "string" && tokenData.scope.trim()
        ? tokenData.scope.trim()
        : extra.fallbackScope,
    clientId: extra.clientId,
    clientSecret: extra.clientSecret,
    tokenEndpoint: extra.tokenEndpoint,
    resource: extra.resource,
    redirectUri: extra.redirectUri
  };
}

export async function refreshMcpOAuthToken(
  mcpUrl: string,
  signal: AbortSignal,
  accountId?: string
): Promise<string | undefined> {
  const key = mcpAuthKey({ url: mcpUrl });
  const record = readMcpAuthRecord(key);
  const resolvedAccountId = accountId ?? record?.activeAccountId;
  const accountOAuth = resolvedAccountId ? record?.accounts?.[resolvedAccountId]?.oauth : undefined;
  const existing = accountOAuth ?? record?.oauth;
  if (!existing?.refreshToken || !existing.tokenEndpoint || !existing.clientId) return undefined;

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: existing.refreshToken,
    client_id: existing.clientId
  });
  if (existing.clientSecret) form.set("client_secret", existing.clientSecret);
  if (existing.resource) form.set("resource", existing.resource);

  try {
    const response = await hostFetch(assertSafeOAuthUrl(existing.tokenEndpoint, "令牌端点"), {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: form.toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 400 || response.status === 401) {
        if (accountOAuth && resolvedAccountId) clearMcpAccountOAuthTokens(key, resolvedAccountId);
        else clearMcpAuth(key, "oauth");
      }
      return undefined;
    }
    const tokenData = await parseTokenResponse(response);
    const updated = buildStoredToken(tokenData, {
      clientId: existing.clientId,
      clientSecret: existing.clientSecret,
      tokenEndpoint: existing.tokenEndpoint,
      resource: existing.resource,
      redirectUri: existing.redirectUri,
      fallbackRefreshToken: existing.refreshToken,
      fallbackScope: existing.scope
    });
    if (accountOAuth && resolvedAccountId) {
      saveMcpAccountOAuthTokens(key, resolvedAccountId, updated);
    } else {
      saveMcpOAuthTokens(key, updated);
    }
    return updated.accessToken;
  } catch {
    return undefined;
  }
}

function renderCallbackHtml(ok: boolean, serverName: string, detail: string): string {
  const safeName = serverName.replace(/[<>&"']/g, "");
  const safeDetail = detail.replace(/[<>&"']/g, "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Ocira MCP ${ok ? "授权成功" : "授权失败"}</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#ffffff;color:#1b1e22;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,"PingFang SC",sans-serif}
    .card{max-width:420px;padding:32px 28px;border-radius:18px;background:#f6f7f9;box-shadow:inset 0 0 0 1px #e3e5e8;text-align:center}
    .dot{display:inline-block;width:10px;height:10px;border-radius:9999px;background:${ok ? "#1f6b3b" : "#b9302c"};margin-right:8px}
    h1{margin:0 0 10px;font-size:18px;font-weight:600;display:flex;align-items:center;justify-content:center}
    p{margin:0;font-size:13.5px;line-height:1.6;color:#525866}
    .brand{margin-top:18px;font-size:12px;color:#6b7280}
    .brand span{color:#ff6a4a;font-weight:600}
  </style>
</head>
<body>
  <div class="card">
    <h1><span class="dot"></span>${ok ? `${safeName} 授权成功` : `${safeName} 授权未完成`}</h1>
    <p>${safeDetail}</p>
    <div class="brand"><span>Ocira</span> · 安全本地 MCP 授权桥接</div>
  </div>
</body>
</html>`;
}

async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  serverName: string,
  supportedAuthMethods: readonly string[] | undefined,
  signal: AbortSignal
): Promise<{ clientId: string; clientSecret?: string }> {
  const authMethod =
    !supportedAuthMethods?.length || supportedAuthMethods.includes("none")
      ? "none"
      : supportedAuthMethods.includes("client_secret_post")
        ? "client_secret_post"
        : supportedAuthMethods[0];
  const response = await hostFetch(registrationEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({
      client_name: "Ocira Desktop",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 403) {
      const figmaTip = /figma/i.test(serverName)
        ? "；如使用 Figma 也可直接切换「Figma 桌面端 (http://127.0.0.1:3845/mcp)」免密连接"
        : "";
      throw new Error(
        `${serverName} 拒绝了动态 OAuth 注册（HTTP 403，服务端仅对白名单客户端开放）。请在安全凭证区填入访问令牌（Bearer Token）或已注册的 OAuth Client ID${figmaTip}。`
      );
    }
    throw new Error(`OAuth 动态客户端注册失败 (HTTP ${response.status})`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  const clientId = typeof data.client_id === "string" ? data.client_id.trim() : "";
  if (!clientId) throw new Error("OAuth 动态客户端注册未返回 client_id");
  const clientSecret = typeof data.client_secret === "string" && data.client_secret.trim()
    ? data.client_secret.trim()
    : undefined;
  return { clientId, clientSecret };
}

export interface AuthorizeMcpOAuthOptions {
  mcpUrl: string;
  serverName: string;
  wwwAuthenticate?: string | null;
  signal: AbortSignal;
  openBrowser: (authUrl: string) => void | Promise<void>;
  /** Optional MCP 2025-11 Client ID Metadata Document URL (CIMD). */
  clientMetadataUrl?: string;
  timeoutMs?: number;
}

/** Run an interactive MCP OAuth 2.1 (PKCE S256 + Loopback Callback) flow. */
export function authorizeMcpOAuth(options: AuthorizeMcpOAuthOptions): Promise<string> {
  const key = mcpAuthKey({ url: options.mcpUrl });
  const existing = inflightFlows.get(key);
  if (existing) return existing;

  const task = runOAuthFlow(key, options).finally(() => {
    if (inflightFlows.get(key) === task) inflightFlows.delete(key);
  });
  inflightFlows.set(key, task);
  return task;
}

async function runOAuthFlow(key: string, options: AuthorizeMcpOAuthOptions): Promise<string> {
  const { mcpUrl, serverName, wwwAuthenticate, signal, openBrowser, timeoutMs = 180_000 } = options;
  signal.throwIfAborted();

  // First try refreshing an existing refresh token silently before bothering the browser.
  const refreshed = await refreshMcpOAuthToken(mcpUrl, signal);
  if (refreshed) return refreshed;

  const metadata = await discoverMcpOAuthMetadata(mcpUrl, wwwAuthenticate, signal);
  signal.throwIfAborted();

  const state = base64Url(randomBytes(24));
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());

  // Start ephemeral loopback callback server on 127.0.0.1.
  let resolveCallback!: (result: { code: string }) => void;
  let rejectCallback!: (error: Error) => void;
  const callbackPromise = new Promise<{ code: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/oauth/callback") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not Found");
      return;
    }
    const err = reqUrl.searchParams.get("error");
    const errDesc = reqUrl.searchParams.get("error_description");
    if (err) {
      const detail = errDesc || err;
      res
        .writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
        .end(renderCallbackHtml(false, serverName, `授权被取消或拒绝（${detail}），你可以关闭此页面并返回 Ocira。`));
      rejectCallback(new Error(`OAuth 授权被拒绝：${detail}`));
      return;
    }
    const returnedState = reqUrl.searchParams.get("state") ?? "";
    const code = reqUrl.searchParams.get("code") ?? "";
    const stateValid =
      returnedState.length === state.length &&
      timingSafeEqual(Buffer.from(returnedState), Buffer.from(state));
    if (!code || !stateValid) {
      res
        .writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
        .end(renderCallbackHtml(false, serverName, "授权回调校验失败（state 不匹配），请返回 Ocira 重试。"));
      rejectCallback(new Error("OAuth 回调 state 校验失败"));
      return;
    }
    res
      .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      .end(renderCallbackHtml(true, serverName, "已完成授权并安全同步到 Ocira，现在可以关闭此浏览器标签页。"));
    resolveCallback({ code });
  });

  const closeServer = () => {
    try {
      server.closeAllConnections();
      server.close();
    } catch {
      /* ignore */
    }
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const timer = setTimeout(() => {
    rejectCallback(new Error("等待浏览器 OAuth 登录超时，请重试"));
  }, timeoutMs);
  timer.unref();

  const onAbort = () => rejectCallback(new Error("OAuth 授权已取消"));
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    const port = (server.address() as { port: number }).port;
    const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;

    const saved = readMcpAuthRecord(key);
    let clientId = saved?.clientId;
    let clientSecret = saved?.clientSecret;
    const cimdUrl = resolveCimdClientId(options.clientMetadataUrl);

    if (!clientId) {
      // MCP 2025-11 CIMD takes precedence when advertised by the authorization server.
      if (metadata.clientIdMetadataDocumentSupported && cimdUrl) {
        clientId = cimdUrl;
      } else if (metadata.registrationEndpoint) {
        try {
          const registered = await registerDynamicClient(
            metadata.registrationEndpoint,
            redirectUri,
            serverName,
            metadata.tokenEndpointAuthMethods,
            signal
          );
          clientId = registered.clientId;
          clientSecret = registered.clientSecret;
        } catch (regErr) {
          // Graceful fallback to CIMD if DCR returned 403/rejected and CIMD URL is available.
          if (cimdUrl) {
            clientId = cimdUrl;
          } else {
            throw regErr;
          }
        }
      } else if (cimdUrl) {
        clientId = cimdUrl;
      } else {
        throw new Error(
          `${serverName} 暂不支持动态 OAuth 注册。请在 Ocira 服务配置的安全凭证区填入访问令牌（PAT / Bearer Token）或自定义 OAuth Client ID。`
        );
      }
    }

    const authUrl = new URL(metadata.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    if (metadata.scope) authUrl.searchParams.set("scope", metadata.scope);
    if (metadata.resource) authUrl.searchParams.set("resource", metadata.resource);

    await openBrowser(authUrl.href);
    const { code } = await callbackPromise;
    signal.throwIfAborted();

    const tokenForm = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier
    });
    if (clientSecret) tokenForm.set("client_secret", clientSecret);
    if (metadata.resource) tokenForm.set("resource", metadata.resource);

    const tokenRes = await hostFetch(metadata.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: tokenForm.toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    });
    if (!tokenRes.ok) {
      void tokenRes.body?.cancel().catch(() => {});
      throw new Error(`OAuth 换取令牌失败 (HTTP ${tokenRes.status})`);
    }
    const tokenData = await parseTokenResponse(tokenRes);
    const stored = buildStoredToken(tokenData, {
      clientId,
      clientSecret,
      tokenEndpoint: metadata.tokenEndpoint,
      resource: metadata.resource,
      redirectUri,
      fallbackScope: metadata.scope
    });
    saveMcpOAuthTokens(key, stored);
    return stored.accessToken;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    closeServer();
  }
}

export interface AuthorizeMcpDeviceFlowOptions {
  mcpUrl: string;
  serverName: string;
  deviceAuthorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  scope?: string;
  signal: AbortSignal;
  openBrowser?: (url: string) => void | Promise<void>;
  onDeviceCode?: (info: {
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    expiresIn: number;
  }) => void;
  accountLabel?: string;
  timeoutMs?: number;
}

/**
 * RFC 8628 OAuth 2.0 Device Authorization Grant for providers without anonymous DCR
 * (e.g. GitHub): zero manual PAT creation, zero Client Secret required.
 */
export async function authorizeMcpDeviceFlow(options: AuthorizeMcpDeviceFlowOptions): Promise<string> {
  const {
    mcpUrl,
    deviceAuthorizationEndpoint,
    tokenEndpoint,
    clientId,
    scope,
    signal,
    openBrowser,
    onDeviceCode,
    accountLabel,
    timeoutMs = 300_000
  } = options;
  signal.throwIfAborted();
  const safeDeviceUrl = assertSafeOAuthUrl(deviceAuthorizationEndpoint, "设备授权端点");
  const safeTokenUrl = assertSafeOAuthUrl(tokenEndpoint, "令牌端点");

  const initBody = new URLSearchParams({ client_id: clientId });
  if (scope?.trim()) initBody.set("scope", scope.trim());

  const initRes = await hostFetch(safeDeviceUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: initBody.toString(),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  });
  if (!initRes.ok) {
    void initRes.body?.cancel().catch(() => {});
    throw new Error(`发起 OAuth 设备码授权失败 (HTTP ${initRes.status})`);
  }
  const initData = await parseTokenResponse(initRes);
  const deviceCode = typeof initData.device_code === "string" ? initData.device_code.trim() : "";
  const userCode = typeof initData.user_code === "string" ? initData.user_code.trim() : "";
  const verificationUri = typeof initData.verification_uri === "string" ? initData.verification_uri.trim() : "";
  const verificationUriComplete =
    typeof initData.verification_uri_complete === "string" && initData.verification_uri_complete.trim()
      ? assertSafeOAuthUrl(initData.verification_uri_complete.trim(), "设备验证页")
      : undefined;
  const expiresIn = Math.max(30, Number(initData.expires_in) || 600);
  let intervalMs = Math.max(1000, (Number(initData.interval) || 5) * 1000);

  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error("设备码授权服务返回缺少 device_code / user_code / verification_uri");
  }
  const safeVerificationUri = assertSafeOAuthUrl(verificationUri, "设备验证页");

  onDeviceCode?.({
    userCode,
    verificationUri: safeVerificationUri,
    ...(verificationUriComplete ? { verificationUriComplete } : {}),
    expiresIn
  });
  if (openBrowser) {
    await openBrowser(verificationUriComplete ?? safeVerificationUri);
  }

  const deadline = Date.now() + Math.min(timeoutMs, expiresIn * 1000);
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, Math.min(intervalMs, Math.max(200, deadline - Date.now())));
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("设备码授权已取消"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });

    const pollBody = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: clientId
    });
    const pollRes = await hostFetch(safeTokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: pollBody.toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    });
    const pollData = await parseTokenResponse(pollRes);
    const err = typeof pollData.error === "string" ? pollData.error : "";
    if (err === "authorization_pending") continue;
    if (err === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (err === "expired_token") throw new Error("设备码已过期，请重新发起登录");
    if (err === "access_denied") throw new Error("已在浏览器取消设备码授权");
    if (err) throw new Error(`设备码授权失败：${String(pollData.error_description ?? err)}`);

    const stored = buildStoredToken(pollData, {
      clientId,
      tokenEndpoint: safeTokenUrl,
      resource: canonicalMcpUrl(mcpUrl),
      fallbackScope: scope
    });
    const key = mcpAuthKey({ url: mcpUrl });
    saveMcpOAuthTokens(key, stored, accountLabel ? { label: accountLabel } : undefined);
    return stored.accessToken;
  }

  throw new Error("等待设备码授权超时，请重试");
}

/**
 * Lightweight endpoint auto-probe: inspects any pasted HTTP(S) MCP URL to detect
 * transport (Streamable HTTP vs Legacy SSE) and auth requirements (none / CIMD / DCR / Device / Credentials)
 * without requiring the user to guess or manually configure parameters.
 */
export async function probeMcpEndpoint(rawUrl: string, signal: AbortSignal): Promise<McpEndpointProbeResult> {
  const url = canonicalMcpUrl(rawUrl);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);

  const classifyUnauthorized = async (
    transport: "streamable-http" | "sse" | "unknown",
    wwwAuthenticate: string | null
  ): Promise<McpEndpointProbeResult> => {
    try {
      const meta = await discoverMcpOAuthMetadata(url, wwwAuthenticate, timeout);
      const authMode = meta.clientIdMetadataDocumentSupported
        ? "oauth-cimd"
        : meta.registrationEndpoint
          ? "oauth-dcr"
          : meta.deviceAuthorizationEndpoint
            ? "oauth-device"
            : "credentials";
      return {
        url,
        reachable: true,
        transport,
        authMode,
        authorizationServer: new URL(meta.authorizationEndpoint).origin,
        ...(meta.scope ? { scopes: meta.scope.split(/\s+/).filter(Boolean) } : {})
      };
    } catch {
      return { url, reachable: true, transport, authMode: "credentials" };
    }
  };

  try {
    const res = await hostFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initializeMcp() }),
      redirect: "error",
      credentials: "omit",
      signal: timeout
    });
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const wwwAuth = res.headers.get("www-authenticate");

    if (res.status === 401 || res.status === 403) {
      void res.body?.cancel().catch(() => {});
      return classifyUnauthorized("streamable-http", wwwAuth);
    }
    if (res.ok && (contentType.includes("application/json") || contentType.includes("text/event-stream"))) {
      let protocolVersion: string | undefined;
      try {
        if (contentType.includes("application/json")) {
          const data = (await res.json()) as { result?: { protocolVersion?: string } };
          protocolVersion = data?.result?.protocolVersion;
        } else {
          void res.body?.cancel().catch(() => {});
        }
      } catch {
        /* ignore */
      }
      return {
        url,
        reachable: true,
        transport: "streamable-http",
        authMode: "none",
        ...(protocolVersion ? { protocolVersion } : {})
      };
    }
    void res.body?.cancel().catch(() => {});

    // Fallback probe for Legacy HTTP+SSE servers (405 Method Not Allowed / 404 / 400 on POST).
    if ([400, 404, 405, 406].includes(res.status)) {
      const sseRes = await hostFetch(url, {
        method: "GET",
        headers: { Accept: "text/event-stream" },
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)])
      });
      const sseType = (sseRes.headers.get("content-type") ?? "").toLowerCase();
      const sseAuth = sseRes.headers.get("www-authenticate");
      void sseRes.body?.cancel().catch(() => {});
      if (sseRes.status === 401 || sseRes.status === 403) {
        return classifyUnauthorized("sse", sseAuth);
      }
      if (sseRes.ok && sseType.includes("text/event-stream")) {
        return { url, reachable: true, transport: "sse", authMode: "none" };
      }
    }

    return {
      url,
      reachable: res.status < 500,
      transport: "unknown",
      authMode: "credentials",
      detail: `HTTP ${res.status}`
    };
  } catch (err) {
    return {
      url,
      reachable: false,
      transport: "unknown",
      authMode: "credentials",
      detail: err instanceof Error ? err.message : String(err)
    };
  }
}
