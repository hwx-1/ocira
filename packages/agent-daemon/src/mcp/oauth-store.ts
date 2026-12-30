import fs from "node:fs";
import path from "node:path";
import type { McpAuthStatusView } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";

export interface StoredMcpOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: number;
  scope?: string;
  clientId?: string;
  clientSecret?: string;
  tokenEndpoint?: string;
  resource?: string;
  redirectUri?: string;
}

export interface StoredMcpAuthRecord {
  oauth?: StoredMcpOAuthTokens;
  bearerToken?: string;
  clientId?: string;
  clientSecret?: string;
  env?: Record<string, string>;
  updatedAt: number;
}

const UNSAFE_ENV_KEY =
  /^(PATH|HOME|USERPROFILE|TMP|TEMP|TMPDIR|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|SHELL|BASH_ENV|ENV|IFS|ZDOTDIR|GCONV_PATH|NODE_.*|DYLD_.*|LD_.*|PYTHON.*|RUBY.*|PERL.*|BUN_.*|ELECTRON_.*|.*_PROXY)$/i;

function maskSecret(secret: string | null | undefined): string | null {
  const s = (secret ?? "").trim();
  if (!s) return null;
  if (s.length <= 6) return "••••";
  return `••••${s.slice(-4)}`;
}

export function canonicalMcpUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new Error("无效的 MCP URL");
  }
  const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
  return `${parsed.origin.toLowerCase()}${normalizedPath}${parsed.search}`;
}

export function mcpAuthKey(input: { url?: string | null; serverId?: string | null; key?: string | null }): string {
  if (input.key && /^(?:url:https?:\/\/|server:[a-zA-Z0-9._-]{1,128}$)/.test(input.key.trim())) {
    const trimmed = input.key.trim();
    if (trimmed.startsWith("url:")) return `url:${canonicalMcpUrl(trimmed.slice(4))}`;
    return trimmed;
  }
  if (input.url && input.url.trim()) {
    return `url:${canonicalMcpUrl(input.url)}`;
  }
  const id = (input.serverId ?? "").trim();
  if (!id || !/^[a-zA-Z0-9._-]{1,128}$/.test(id)) {
    throw new Error("缺少有效的 MCP 服务标识或端点地址");
  }
  return `server:${id}`;
}

function authVaultFilePath(): string {
  const dir = path.resolve(daemonConfig.homeDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realDir = fs.realpathSync(dir);
  const file = path.resolve(realDir, "mcp-auth.json");
  if (path.dirname(file) !== realDir) throw new Error("非法 MCP 凭证路径");
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("MCP 凭证文件不能是符号链接");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return file;
}

function readAllRecords(): Record<string, StoredMcpAuthRecord> {
  const file = authVaultFilePath();
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, StoredMcpAuthRecord>;
  } catch {
    return {};
  }
}

function writeAllRecords(records: Record<string, StoredMcpAuthRecord>): void {
  const file = authVaultFilePath();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx"
    });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }
}

export function readMcpAuthRecord(key: string): StoredMcpAuthRecord | undefined {
  return readAllRecords()[key];
}

export function saveMcpOAuthTokens(key: string, oauth: StoredMcpOAuthTokens): void {
  const all = readAllRecords();
  const prev = all[key];
  all[key] = {
    ...prev,
    oauth: {
      ...prev?.oauth,
      ...oauth
    },
    updatedAt: Date.now()
  };
  writeAllRecords(all);
}

export function saveMcpStaticCredentials(
  key: string,
  patch: {
    replaceHttpAuth?: boolean;
    bearerToken?: string | null;
    clientId?: string | null;
    clientSecret?: string | null;
    env?: Record<string, string | null>;
  }
): McpAuthStatusView {
  const all = readAllRecords();
  const prev: StoredMcpAuthRecord = all[key] ?? { updatedAt: Date.now() };
  const next: StoredMcpAuthRecord = { ...prev, updatedAt: Date.now() };

  // Explicit account changes must not silently reuse a cached token or a
  // different OAuth client's secret. Validate before the single vault write.
  if (patch.replaceHttpAuth) {
    if (!key.startsWith("url:") || (!patch.bearerToken?.trim() && !patch.clientId?.trim())) {
      throw new Error("请选择有效的 HTTP 凭证");
    }
    delete next.oauth;
    delete next.bearerToken;
    delete next.clientId;
    delete next.clientSecret;
  }
  if (patch.bearerToken !== undefined) {
    const trimmed = (patch.bearerToken ?? "").trim();
    if (!trimmed) {
      delete next.bearerToken;
    } else {
      if (/[\0\r\n]/.test(trimmed)) throw new Error("访问令牌不能包含换行或控制字符");
      next.bearerToken = trimmed;
    }
  }

  if (patch.clientId !== undefined) {
    const trimmed = (patch.clientId ?? "").trim();
    if (!trimmed) delete next.clientId;
    else {
      if (/[\0\r\n]/.test(trimmed)) throw new Error("Client ID 格式无效");
      next.clientId = trimmed;
    }
  }

  if (patch.clientSecret !== undefined) {
    const trimmed = (patch.clientSecret ?? "").trim();
    if (!trimmed) delete next.clientSecret;
    else {
      if (/[\0\r\n]/.test(trimmed)) throw new Error("Client Secret 格式无效");
      next.clientSecret = trimmed;
    }
  }

  if (patch.env !== undefined) {
    const env: Record<string, string> = { ...(prev.env ?? {}) };
    for (const [rawKey, rawVal] of Object.entries(patch.env)) {
      const k = rawKey.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || UNSAFE_ENV_KEY.test(k)) {
        throw new Error(`不允许配置受限环境变量名：${k}`);
      }
      if (rawVal === null || rawVal === "") {
        delete env[k];
      } else {
        const val = String(rawVal);
        if (val.includes("\0")) throw new Error(`环境变量 ${k} 包含非法空字符`);
        env[k] = val;
      }
    }
    if (Object.keys(env).length) next.env = env;
    else delete next.env;
  }

  const hasAny =
    Boolean(next.oauth?.accessToken) ||
    Boolean(next.bearerToken) ||
    Boolean(next.clientId) ||
    Boolean(next.env && Object.keys(next.env).length);
  if (hasAny) all[key] = next;
  else delete all[key];
  writeAllRecords(all);
  return getMcpAuthStatus(key);
}

export function clearMcpAuth(key: string, scope: "all" | "oauth" | "credentials" = "all"): boolean {
  const all = readAllRecords();
  const prev = all[key];
  if (!prev) return false;
  if (scope === "all") {
    delete all[key];
  } else if (scope === "oauth") {
    const next = { ...prev, updatedAt: Date.now() };
    delete next.oauth;
    if (!next.bearerToken && !next.clientId && !next.env) delete all[key];
    else all[key] = next;
  } else {
    const next = { ...prev, updatedAt: Date.now() };
    delete next.bearerToken;
    delete next.clientId;
    delete next.clientSecret;
    delete next.env;
    if (!next.oauth) delete all[key];
    else all[key] = next;
  }
  writeAllRecords(all);
  return true;
}

export function getMcpAuthStatus(key: string): McpAuthStatusView {
  const record = readAllRecords()[key];
  if (!record) {
    return {
      hasOAuthToken: false,
      oauthExpired: false,
      hasBearerToken: false,
      bearerHint: null,
      hasClientId: false,
      envKeys: []
    };
  }
  const hasOAuthToken = Boolean(record.oauth?.accessToken);
  const oauthExpired = Boolean(
    hasOAuthToken &&
      typeof record.oauth?.expiresAt === "number" &&
      record.oauth.expiresAt <= Date.now() + 30_000
  );
  return {
    hasOAuthToken,
    oauthExpired,
    hasBearerToken: Boolean(record.bearerToken),
    bearerHint: maskSecret(record.bearerToken),
    hasClientId: Boolean(record.clientId || record.oauth?.clientId),
    envKeys: Object.keys(record.env ?? {}).sort(),
    updatedAt: record.updatedAt
  };
}

/** Resolve stored Bearer/OAuth Authorization header for an HTTP MCP endpoint. */
export function resolveMcpHttpAuth(url: string, serverId?: string): {
  authorization?: string;
  oauthExpired: boolean;
  hasRefreshToken: boolean;
} {
  const keys = [
    ...(serverId ? [`server:${serverId}`] : []),
    mcpAuthKey({ url })
  ];
  const all = readAllRecords();
  for (const key of keys) {
    const record = all[key];
    if (!record) continue;
    if (record.bearerToken) {
      const token = record.bearerToken.replace(/^Bearer\s+/i, "");
      return { authorization: `Bearer ${token}`, oauthExpired: false, hasRefreshToken: false };
    }
    if (record.oauth?.accessToken) {
      const expired =
        typeof record.oauth.expiresAt === "number" && record.oauth.expiresAt <= Date.now() + 30_000;
      return {
        authorization: `${record.oauth.tokenType || "Bearer"} ${record.oauth.accessToken}`,
        oauthExpired: expired,
        hasRefreshToken: Boolean(record.oauth.refreshToken)
      };
    }
  }
  return { oauthExpired: false, hasRefreshToken: false };
}

/** Resolve stored env vars for a user-approved local stdio MCP server. */
export function resolveMcpStdioEnv(serverId?: string): Record<string, string> {
  if (!serverId) return {};
  const record = readAllRecords()[`server:${serverId}`];
  if (!record?.env) return {};
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(record.env)) {
    if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && !UNSAFE_ENV_KEY.test(key) && typeof value === "string" && !value.includes("\0")) {
      safe[key] = value;
    }
  }
  return safe;
}
