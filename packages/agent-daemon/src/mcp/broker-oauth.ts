import type { MainstreamMcpEntry, McpOAuthBrokerProvider } from "@myagent/protocol-sdk";
import { cloudSession } from "../system/cloud-session.js";
import { hostFetch } from "../system/host-http.js";
import { authorizeMcpDeviceFlow } from "./oauth.js";
import { saveMcpAccount, saveMcpOAuthTokens, saveMcpStaticCredentials } from "./oauth-store.js";

export interface CloudMcpOAuthProviderInfo {
  id: McpOAuthBrokerProvider;
  configured: boolean;
  supportsDeviceFlow?: boolean;
  clientId?: string;
}

export interface BrokerOAuthResult {
  authorized: boolean;
  source: "cloud-broker" | "device-flow";
  label: string;
  accountLabel?: string;
}

function resolveRelayUrl(explicit?: string): string | undefined {
  const raw = (
    explicit ??
    cloudSession.getCloudUrl() ??
    process.env.OCIRA_CLOUD_URL ??
    process.env.MYAGENT_CLOUD_URL ??
    ""
  ).trim();
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return undefined;
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export async function fetchCloudMcpOAuthProviders(
  signal: AbortSignal,
  explicitCloudUrl?: string
): Promise<{ cloudUrl: string; providers: CloudMcpOAuthProviderInfo[] } | null> {
  const cloudUrl = resolveRelayUrl(explicitCloudUrl);
  if (!cloudUrl) return null;
  try {
    const res = await hostFetch(`${cloudUrl}/v1/mcp-oauth/providers`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)])
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const data = (await res.json()) as { providers?: CloudMcpOAuthProviderInfo[] };
    return { cloudUrl, providers: Array.isArray(data?.providers) ? data.providers : [] };
  } catch {
    return null;
  }
}

/**
 * Automated browser OAuth for non-DCR providers (GitHub, Slack, Asana, Feishu):
 * 1. If Ocira Cloud-Relay OAuth Broker has this provider configured: opens system browser
 *    straight to the provider's official OAuth consent page and polls the single-consume
 *    broker handoff (zero tokens persisted on relay; written strictly to local 0600 vault).
 * 2. Otherwise, if RFC 8628 Device Flow clientId is available (from relay public clientId or
 *    local env var), automatically launches GitHub Device Flow in the browser.
 */
export async function authorizeMcpViaBrokerOrDevice(options: {
  preset: MainstreamMcpEntry;
  authKey: string;
  signal: AbortSignal;
  openBrowser: (url: string) => void | Promise<void>;
  onDeviceCode?: (info: {
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    expiresIn: number;
  }) => void;
  cloudUrl?: string;
  pollIntervalMs?: number;
}): Promise<BrokerOAuthResult | null> {
  const { preset, authKey, signal, openBrowser, onDeviceCode } = options;
  const brokerProvider = preset.oauthBrokerProvider;
  const brokerInfo = brokerProvider ? await fetchCloudMcpOAuthProviders(signal, options.cloudUrl) : null;
  const matchedProvider = brokerProvider
    ? brokerInfo?.providers.find((p) => p.id === brokerProvider)
    : undefined;

  // Path 1: Ocira Cloud-Relay 1-Click Browser OAuth Broker
  if (brokerInfo && matchedProvider?.configured && brokerProvider) {
    const startRes = await hostFetch(`${brokerInfo.cloudUrl}/v1/mcp-oauth/desktop-start`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ provider: brokerProvider }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    });
    if (startRes.ok) {
      const started = (await startRes.json()) as { flowId?: string; authorizeUrl?: string; expiresIn?: number };
      if (started.flowId && started.authorizeUrl) {
        await openBrowser(started.authorizeUrl);
        const deadline = Date.now() + Math.min((started.expiresIn ?? 300) * 1000, 300_000);
        const interval = options.pollIntervalMs ?? 1500;
        while (Date.now() < deadline) {
          signal.throwIfAborted();
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, interval);
            t.unref();
            signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("授权已取消")); }, { once: true });
          });
          const pollRes = await hostFetch(
            `${brokerInfo.cloudUrl}/v1/mcp-oauth/desktop-poll?flow_id=${encodeURIComponent(started.flowId)}`,
            {
              method: "GET",
              headers: { Accept: "application/json" },
              signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
            }
          );
          if (!pollRes.ok) {
            void pollRes.body?.cancel().catch(() => {});
            continue;
          }
          const polled = (await pollRes.json()) as {
            status?: string;
            error?: string;
            accessToken?: string;
            refreshToken?: string;
            expiresIn?: number;
            accountLabel?: string;
            tokenEndpoint?: string;
          };
          if (polled.status === "pending") continue;
          if (polled.status === "completed" && polled.accessToken) {
            const accountLabel = polled.accountLabel || `${preset.name} OAuth`;
            if (preset.transport === "http") {
              saveMcpOAuthTokens(
                authKey,
                {
                  clientId: `ocira-broker:${brokerProvider}`,
                  tokenEndpoint: polled.tokenEndpoint ?? `${brokerInfo.cloudUrl}/v1/mcp-oauth/${brokerProvider}/callback`,
                  accessToken: polled.accessToken,
                  ...(polled.refreshToken ? { refreshToken: polled.refreshToken } : {}),
                  ...(polled.expiresIn ? { expiresAt: Date.now() + polled.expiresIn * 1000 } : {})
                },
                { label: accountLabel }
              );
              saveMcpAccount(authKey, {
                id: `broker_${brokerProvider}`,
                label: accountLabel,
                bearerToken: polled.accessToken,
                activate: true
              });
            } else {
              saveMcpStaticCredentials(authKey, { bearerToken: polled.accessToken });
            }
            return {
              authorized: true,
              source: "cloud-broker",
              label: `已完成 ${preset.nameZh} 一键浏览器 OAuth 授权`,
              accountLabel
            };
          }
          throw new Error(polled.error || `${preset.nameZh} 浏览器 OAuth 授权未完成`);
        }
        throw new Error(`等待 ${preset.nameZh} 浏览器 OAuth 授权超时`);
      }
    }
  }

  // Path 2: Direct RFC 8628 Device Flow (e.g. GitHub public clientId from relay or env)
  const deviceCfg = preset.oauthDeviceFlow;
  const deviceClientId =
    (deviceCfg?.clientIdEnvVar ? process.env[deviceCfg.clientIdEnvVar]?.trim() : undefined) ||
    matchedProvider?.clientId?.trim() ||
    deviceCfg?.defaultClientId?.trim();
  if (deviceCfg && deviceClientId) {
    const token = await authorizeMcpDeviceFlow({
      mcpUrl: preset.url ?? `https://device.local/${encodeURIComponent(preset.name)}`,
      serverName: preset.name,
      deviceAuthorizationEndpoint: deviceCfg.deviceAuthorizationEndpoint,
      tokenEndpoint: deviceCfg.tokenEndpoint,
      clientId: deviceClientId,
      scope: deviceCfg.scope,
      signal,
      onDeviceCode: (info) => {
        onDeviceCode?.(info);
        void openBrowser(info.verificationUriComplete ?? info.verificationUri);
      }
    });
    if (!preset.url) {
      saveMcpStaticCredentials(authKey, { bearerToken: token });
    }
    return {
      authorized: true,
      source: "device-flow",
      label: `已完成 ${preset.nameZh} 浏览器设备码授权`
    };
  }

  return null;
}
