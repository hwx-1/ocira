import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { McpAccountSummary, McpAuthStatusView } from "@myagent/protocol-sdk";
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

export interface StoredMcpAccount {
  id: string;
  label: string;
  identity?: string;
  oauth?: StoredMcpOAuthTokens;
  bearerToken?: string;
  updatedAt: number;
}

export interface StoredMcpAuthRecord {
  oauth?: StoredMcpOAuthTokens;
  bearerToken?: string;
  clientId?: string;
  clientSecret?: string;
  env?: Record<string, string>;
  /** Custom HTTP headers stored securely in the 0600 vault (e.g. x-api-key). */
  headers?: Record<string, string>;
  /** Declarative non-secret/secret config fields for plugins and MCP servers. */
  config?: Record<string, string | boolean>;
  /** Multi-account records keyed by account ID (Antigravity-style). */
  accounts?: Record<string, StoredMcpAccount>;
  activeAccountId?: string;
  updatedAt: number;
}

const UNSAFE_ENV_KEY =
  /^(PATH|HOME|USERPROFILE|TMP|TEMP|TMPDIR|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|SHELL|BASH_ENV|ENV|IFS|ZDOTDIR|GCONV_PATH|NODE_.*|DYLD_.*|LD_.*|PYTHON.*|RUBY.*|PERL.*|BUN_.*|ELECTRON_.*|.*_PROXY)$/i;

const FORBIDDEN_HTTP_HEADER =
  /^(host|content-length|transfer-encoding|connection|keep-alive|cookie|set-cookie|te|upgrade|proxy-authorization|proxy-authenticate|mcp-session-id|mcp-protocol-version)$/i;

function maskSecret(secret: string | null | undefined): string | null {
  const s = (secret ?? "").trim();
  if (!s) return null;
  if (s.length <= 6) return "••••";
  return `••••${s.slice(-4)}`;
}

export function isValidSafeHttpHeaderName(name: string): boolean {
  const trimmed = name.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(trimmed) && !FORBIDDEN_HTTP_HEADER.test(trimmed);
}

export function canonicalMcpUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new Error("无效的 MCP URL");
  }
  const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
  return `${parsed.origin.toLowerCase()}${normalizedPath}${parsed.search}`;
}

export function mcpAuthKey(input: { url?: string | null; serverId?: string | null; pluginId?: string | null; key?: string | null }): string {
  if (input.key && /^(?:url:https?:\/\/|server:[a-zA-Z0-9._-]{1,128}$|plugin:[a-zA-Z0-9._:@/-]{1,200}$)/.test(input.key.trim())) {
    const trimmed = input.key.trim();
    if (trimmed.startsWith("url:")) return `url:${canonicalMcpUrl(trimmed.slice(4))}`;
    return trimmed;
  }
  if (input.url && input.url.trim()) {
    return `url:${canonicalMcpUrl(input.url)}`;
  }
  if (input.pluginId && input.pluginId.trim()) {
    const pid = input.pluginId.trim();
    if (!/^[a-zA-Z0-9._:@/-]{1,200}$/.test(pid) || pid.includes("..")) {
      throw new Error("无效的插件凭证标识");
    }
    return `plugin:${pid}`;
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

function recordHasContent(next: StoredMcpAuthRecord): boolean {
  return Boolean(
    next.oauth?.accessToken ||
    next.bearerToken ||
    next.clientId ||
    (next.env && Object.keys(next.env).length) ||
    (next.headers && Object.keys(next.headers).length) ||
    (next.config && Object.keys(next.config).length) ||
    (next.accounts && Object.keys(next.accounts).length)
  );
}

export function readMcpAuthRecord(key: string): StoredMcpAuthRecord | undefined {
  return readAllRecords()[key];
}

export function saveMcpOAuthTokens(key: string, oauth: StoredMcpOAuthTokens, accountOptions?: { accountId?: string; label?: string; identity?: string }): void {
  const all = readAllRecords();
  const prev = all[key];
  const mergedOAuth: StoredMcpOAuthTokens = { ...prev?.oauth, ...oauth };
  const next: StoredMcpAuthRecord = {
    ...prev,
    oauth: mergedOAuth,
    updatedAt: Date.now()
  };
  if (accountOptions?.accountId || accountOptions?.label || prev?.accounts) {
    const accounts = { ...(prev?.accounts ?? {}) };
    const id = accountOptions?.accountId ?? prev?.activeAccountId ?? `acc_${randomUUID().slice(0, 8)}`;
    const priorAcc = accounts[id];
    accounts[id] = {
      id,
      label: accountOptions?.label?.trim() || priorAcc?.label || "default",
      ...(accountOptions?.identity ? { identity: accountOptions.identity.trim() } : priorAcc?.identity ? { identity: priorAcc.identity } : {}),
      oauth: mergedOAuth,
      updatedAt: Date.now()
    };
    next.accounts = accounts;
    next.activeAccountId = id;
  }
  all[key] = next;
  writeAllRecords(all);
}

export function saveMcpAccountOAuthTokens(key: string, accountId: string, tokens: StoredMcpOAuthTokens): void {
  const all = readAllRecords();
  const prev = all[key];
  if (!prev?.accounts?.[accountId]) {
    saveMcpOAuthTokens(key, tokens);
    return;
  }
  const now = Date.now();
  all[key] = {
    ...prev,
    accounts: {
      ...prev.accounts,
      [accountId]: {
        ...prev.accounts[accountId],
        oauth: tokens,
        updatedAt: now
      }
    },
    updatedAt: now
  };
  writeAllRecords(all);
}

export function clearMcpAccountOAuthTokens(key: string, accountId: string): void {
  const all = readAllRecords();
  const prev = all[key];
  const acc = prev?.accounts?.[accountId];
  if (!prev || !acc) return;
  const nextAcc = { ...acc, updatedAt: Date.now() };
  delete nextAcc.oauth;
  all[key] = {
    ...prev,
    accounts: { ...prev.accounts, [accountId]: nextAcc },
    updatedAt: Date.now()
  };
  writeAllRecords(all);
}

export function saveMcpAccount(
  key: string,
  input: {
    id?: string;
    label: string;
    identity?: string;
    oauth?: StoredMcpOAuthTokens;
    bearerToken?: string;
    activate?: boolean;
  }
): McpAuthStatusView {
  const label = input.label.trim().slice(0, 64);
  if (!label) throw new Error("账号标签不能为空");
  if (!input.oauth?.accessToken && !input.bearerToken?.trim()) {
    throw new Error("账号必须包含 OAuth 令牌或访问令牌");
  }
  if (input.bearerToken && /[\0\r\n]/.test(input.bearerToken)) {
    throw new Error("访问令牌不能包含换行或控制字符");
  }
  const all = readAllRecords();
  const prev: StoredMcpAuthRecord = all[key] ?? { updatedAt: Date.now() };
  const accounts = { ...(prev.accounts ?? {}) };
  const id = input.id?.trim() || `acc_${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  accounts[id] = {
    id,
    label,
    ...(input.identity?.trim() ? { identity: input.identity.trim().slice(0, 160) } : {}),
    ...(input.oauth ? { oauth: input.oauth } : {}),
    ...(input.bearerToken?.trim() ? { bearerToken: input.bearerToken.trim() } : {}),
    updatedAt: now
  };
  const next: StoredMcpAuthRecord = {
    ...prev,
    accounts,
    activeAccountId: input.activate === false ? (prev.activeAccountId ?? id) : id,
    updatedAt: now
  };
  all[key] = next;
  writeAllRecords(all);
  return getMcpAuthStatus(key);
}

export function selectMcpAccount(key: string, accountId: string): McpAuthStatusView {
  const all = readAllRecords();
  const prev = all[key];
  if (!prev?.accounts?.[accountId]) throw new Error("未找到指定的账号");
  all[key] = { ...prev, activeAccountId: accountId, updatedAt: Date.now() };
  writeAllRecords(all);
  return getMcpAuthStatus(key);
}

export function removeMcpAccount(key: string, accountId: string): McpAuthStatusView {
  const all = readAllRecords();
  const prev = all[key];
  if (!prev?.accounts?.[accountId]) return getMcpAuthStatus(key);
  const accounts = { ...prev.accounts };
  delete accounts[accountId];
  const remainingIds = Object.keys(accounts);
  const next: StoredMcpAuthRecord = { ...prev, updatedAt: Date.now() };
  if (remainingIds.length) {
    next.accounts = accounts;
    if (next.activeAccountId === accountId) next.activeAccountId = remainingIds[0];
  } else {
    delete next.accounts;
    delete next.activeAccountId;
  }
  if (recordHasContent(next)) all[key] = next;
  else delete all[key];
  writeAllRecords(all);
  return getMcpAuthStatus(key);
}

export function listMcpAccounts(key: string): McpAccountSummary[] {
  const record = readAllRecords()[key];
  if (!record?.accounts) return [];
  return Object.values(record.accounts)
    .map((acc): McpAccountSummary => ({
      id: acc.id,
      label: acc.label,
      ...(acc.identity ? { identity: acc.identity } : {}),
      kind: acc.oauth?.accessToken ? "oauth" : "bearer",
      ...(acc.oauth?.accessToken
        ? {
            expired: Boolean(
              typeof acc.oauth.expiresAt === "number" && acc.oauth.expiresAt <= Date.now() + 30_000
            )
          }
        : {}),
      updatedAt: acc.updatedAt
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function saveMcpStaticCredentials(
  key: string,
  patch: {
    replaceHttpAuth?: boolean;
    bearerToken?: string | null;
    clientId?: string | null;
    clientSecret?: string | null;
    env?: Record<string, string | null>;
    headers?: Record<string, string | null>;
    config?: Record<string, string | boolean | null>;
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

  if (patch.headers !== undefined) {
    const headers: Record<string, string> = { ...(prev.headers ?? {}) };
    for (const [rawKey, rawVal] of Object.entries(patch.headers)) {
      const k = rawKey.trim();
      if (!isValidSafeHttpHeaderName(k)) {
        throw new Error(`不允许配置受限 HTTP 请求头：${k}`);
      }
      if (rawVal === null || rawVal === "") {
        delete headers[k];
      } else {
        const val = String(rawVal).trim();
        if (/[\0\r\n]/.test(val)) throw new Error(`HTTP 请求头 ${k} 不能包含换行或控制字符`);
        headers[k] = val;
      }
    }
    if (Object.keys(headers).length) next.headers = headers;
    else delete next.headers;
  }

  if (patch.config !== undefined) {
    const config: Record<string, string | boolean> = { ...(prev.config ?? {}) };
    for (const [rawKey, rawVal] of Object.entries(patch.config)) {
      const k = rawKey.trim();
      if (!/^[A-Za-z0-9_.-]{1,96}$/.test(k)) throw new Error(`配置字段名无效：${k}`);
      if (rawVal === null || rawVal === "") {
        delete config[k];
      } else if (typeof rawVal === "boolean") {
        config[k] = rawVal;
      } else {
        const val = String(rawVal);
        if (val.includes("\0")) throw new Error(`配置项 ${k} 包含非法空字符`);
        config[k] = val;
      }
    }
    if (Object.keys(config).length) next.config = config;
    else delete next.config;
  }

  if (recordHasContent(next)) all[key] = next;
  else delete all[key];
  writeAllRecords(all);
  return getMcpAuthStatus(key);
}

export function readMcpConfigValues(key: string): Record<string, string | boolean> {
  return { ...(readAllRecords()[key]?.config ?? {}) };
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
    if (next.accounts) {
      const remaining = Object.fromEntries(Object.entries(next.accounts).filter(([, acc]) => Boolean(acc.bearerToken)));
      if (Object.keys(remaining).length) {
        next.accounts = remaining;
        if (next.activeAccountId && !remaining[next.activeAccountId]) next.activeAccountId = Object.keys(remaining)[0];
      } else {
        delete next.accounts;
        delete next.activeAccountId;
      }
    }
    if (!recordHasContent(next)) delete all[key];
    else all[key] = next;
  } else {
    const next = { ...prev, updatedAt: Date.now() };
    delete next.bearerToken;
    delete next.clientId;
    delete next.clientSecret;
    delete next.env;
    delete next.headers;
    delete next.config;
    if (!recordHasContent(next)) delete all[key];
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
  const activeAccount = record.activeAccountId ? record.accounts?.[record.activeAccountId] : undefined;
  const effectiveOAuth = activeAccount?.oauth ?? record.oauth;
  const effectiveBearer = activeAccount?.bearerToken ?? record.bearerToken;
  const hasOAuthToken = Boolean(effectiveOAuth?.accessToken);
  const oauthExpired = Boolean(
    hasOAuthToken &&
      typeof effectiveOAuth?.expiresAt === "number" &&
      effectiveOAuth.expiresAt <= Date.now() + 30_000
  );
  const accounts = listMcpAccounts(key);
  const headerKeys = Object.keys(record.headers ?? {}).sort();
  const configKeys = Object.keys(record.config ?? {}).sort();
  return {
    hasOAuthToken,
    oauthExpired,
    hasBearerToken: Boolean(effectiveBearer),
    bearerHint: maskSecret(effectiveBearer),
    hasClientId: Boolean(record.clientId || effectiveOAuth?.clientId),
    envKeys: Object.keys(record.env ?? {}).sort(),
    ...(headerKeys.length ? { headerKeys } : {}),
    ...(configKeys.length ? { configKeys } : {}),
    ...(accounts.length ? { accounts, activeAccountId: record.activeAccountId ?? accounts[0].id } : {}),
    updatedAt: record.updatedAt
  };
}

/** Resolve stored Bearer/OAuth Authorization header for an HTTP MCP endpoint. */
export function resolveMcpHttpAuth(
  url: string,
  serverId?: string,
  options?: { accountId?: string; bearerTokenEnvVar?: string; pluginId?: string }
): {
  authorization?: string;
  oauthExpired: boolean;
  hasRefreshToken: boolean;
  headers: Record<string, string>;
} {
  const keys = [
    ...(options?.pluginId ? [`plugin:${options.pluginId}`] : []),
    ...(serverId ? [`server:${serverId}`] : []),
    mcpAuthKey({ url })
  ];
  const all = readAllRecords();
  const headers: Record<string, string> = {};
  let authResult: { authorization?: string; oauthExpired: boolean; hasRefreshToken: boolean } | undefined;

  // Merge safe custom vault headers from matching records (URL-level overridden by server/plugin-level)
  for (const key of [...keys].reverse()) {
    const rec = all[key];
    if (!rec?.headers) continue;
    for (const [k, v] of Object.entries(rec.headers)) {
      if (isValidSafeHttpHeaderName(k) && typeof v === "string" && !/[\0\r\n]/.test(v)) {
        headers[k] = v;
      }
    }
  }

  for (const key of keys) {
    const record = all[key];
    if (!record) continue;
    const requestedAccId = options?.accountId ?? record.activeAccountId;
    const account = requestedAccId ? record.accounts?.[requestedAccId] : undefined;
    if (account?.bearerToken) {
      const token = account.bearerToken.replace(/^Bearer\s+/i, "");
      authResult = { authorization: `Bearer ${token}`, oauthExpired: false, hasRefreshToken: false };
      break;
    }
    if (account?.oauth?.accessToken) {
      const expired = typeof account.oauth.expiresAt === "number" && account.oauth.expiresAt <= Date.now() + 30_000;
      const scheme = !account.oauth.tokenType || /^bearer$/i.test(account.oauth.tokenType) ? "Bearer" : account.oauth.tokenType;
      authResult = {
        authorization: `${scheme} ${account.oauth.accessToken}`,
        oauthExpired: expired,
        hasRefreshToken: Boolean(account.oauth.refreshToken)
      };
      break;
    }
    if (record.bearerToken) {
      const token = record.bearerToken.replace(/^Bearer\s+/i, "");
      authResult = { authorization: `Bearer ${token}`, oauthExpired: false, hasRefreshToken: false };
      break;
    }
    if (record.oauth?.accessToken) {
      const expired =
        typeof record.oauth.expiresAt === "number" && record.oauth.expiresAt <= Date.now() + 30_000;
      const scheme = !record.oauth.tokenType || /^bearer$/i.test(record.oauth.tokenType) ? "Bearer" : record.oauth.tokenType;
      authResult = {
        authorization: `${scheme} ${record.oauth.accessToken}`,
        oauthExpired: expired,
        hasRefreshToken: Boolean(record.oauth.refreshToken)
      };
      break;
    }
  }

  if (!authResult?.authorization && options?.bearerTokenEnvVar) {
    const envVar = options.bearerTokenEnvVar.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(envVar) && !UNSAFE_ENV_KEY.test(envVar)) {
      const envVal = process.env[envVar]?.trim();
      if (envVal && !/[\0\r\n]/.test(envVal)) {
        authResult = {
          authorization: `Bearer ${envVal.replace(/^Bearer\s+/i, "")}`,
          oauthExpired: false,
          hasRefreshToken: false
        };
      }
    }
  }

  return {
    ...(authResult ?? { oauthExpired: false, hasRefreshToken: false }),
    headers
  };
}

/** Resolve stored env vars for a user-approved local stdio MCP server or plugin. */
export function resolveMcpStdioEnv(serverId?: string, pluginId?: string): Record<string, string> {
  const keys = [
    ...(pluginId ? [`plugin:${pluginId}`] : []),
    ...(serverId ? [`server:${serverId}`] : [])
  ];
  if (!keys.length) return {};
  const all = readAllRecords();
  const safe: Record<string, string> = {};
  for (const key of keys) {
    const record = all[key];
    if (!record?.env) continue;
    for (const [envKey, value] of Object.entries(record.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(envKey) && !UNSAFE_ENV_KEY.test(envKey) && typeof value === "string" && !value.includes("\0")) {
        safe[envKey] = value;
      }
    }
  }
  return safe;
}
