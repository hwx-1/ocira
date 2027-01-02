import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAINSTREAM_MCP_CATALOG,
  matchMainstreamMcpServer,
  parseCodexMcpTomlSections,
  type BotMcpServerConfig,
  type McpAuthStatusView
} from "@myagent/protocol-sdk";
import { hostFetch } from "../system/host-http.js";
import { mcpSection } from "../plugin-scanner/mcp.js";
import { PluginScanner } from "../plugin-scanner/scanner.js";
import {
  getMcpAuthStatus,
  isValidSafeHttpHeaderName,
  mcpAuthKey,
  saveMcpStaticCredentials
} from "./oauth-store.js";
import { sharedMcpPool } from "./connection-pool.js";
import { saveBotMcpServer, saveUserMcpServer } from "../system/bot-mcp.js";
import type { BotRow } from "../db/sqlite.js";

const OFFICIAL_MCP_REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0/servers";

export interface OfficialMcpRegistryItem {
  id: string;
  name: string;
  description: string;
  version?: string;
  repositoryUrl?: string;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  envKeys: string[];
  source: "official-registry" | "catalog";
  matchedPresetId?: string;
}

export interface OfficialMcpRegistrySearchResult {
  source: "official-registry" | "catalog-fallback";
  items: OfficialMcpRegistryItem[];
  warning?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isPlaceholder(val: string): boolean {
  const t = val.trim();
  return !t || /^\$\{[^}]+\}$/.test(t) || /^<[^>]+>$/.test(t) || /^YOUR_[A-Z0-9_]+$/i.test(t) || /^\[redacted\]$/i.test(t);
}

function normalizeRegistryServer(entry: unknown): OfficialMcpRegistryItem | null {
  if (!isRecord(entry)) return null;
  const server = isRecord(entry.server) ? entry.server : entry;
  const rawName = typeof server.name === "string" ? server.name.trim() : "";
  if (!rawName) return null;
  const displayName = rawName.split("/").pop()?.replace(/[^a-zA-Z0-9._ -]/g, "-") || rawName;
  const description = typeof server.description === "string" ? server.description.trim().slice(0, 240) : "";
  const version = typeof server.version === "string" ? server.version.trim() : undefined;
  const repoObj = isRecord(server.repository) ? server.repository : undefined;
  const repositoryUrl = typeof repoObj?.url === "string" ? repoObj.url : undefined;

  // 1. Prefer official remote HTTP/SSE endpoints (zero local install).
  const remotes = Array.isArray(server.remotes) ? server.remotes : [];
  for (const remote of remotes) {
    if (!isRecord(remote) || typeof remote.url !== "string") continue;
    const url = remote.url.trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const matched = matchMainstreamMcpServer({ name: displayName, url });
    return {
      id: rawName,
      name: matched?.name ?? displayName,
      description: description || matched?.descriptionZh || rawName,
      version,
      repositoryUrl,
      transport: "http",
      url,
      envKeys: [],
      source: "official-registry",
      ...(matched ? { matchedPresetId: matched.id } : {})
    };
  }

  // 2. Fallback to npm / pypi packages -> npx / uvx.
  const packages = Array.isArray(server.packages) ? server.packages : [];
  for (const pkg of packages) {
    if (!isRecord(pkg)) continue;
    const regType = String(pkg.registryType ?? pkg.registry_type ?? pkg.registry_name ?? "").toLowerCase();
    const identifier = String(pkg.identifier ?? pkg.name ?? "").trim();
    if (!identifier) continue;
    const envVars = Array.isArray(pkg.environmentVariables)
      ? pkg.environmentVariables
      : Array.isArray(pkg.environment_variables)
        ? pkg.environment_variables
        : [];
    const envKeys = envVars
      .map((item) => (isRecord(item) && typeof item.name === "string" ? item.name.trim() : ""))
      .filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));

    if (regType === "npm") {
      const args = ["-y", identifier];
      const matched = matchMainstreamMcpServer({ name: displayName, args });
      return {
        id: rawName,
        name: matched?.name ?? displayName,
        description: description || matched?.descriptionZh || rawName,
        version,
        repositoryUrl,
        transport: "stdio",
        command: "npx",
        args,
        envKeys,
        source: "official-registry",
        ...(matched ? { matchedPresetId: matched.id } : {})
      };
    }
    if (regType === "pypi") {
      const args = [identifier];
      const matched = matchMainstreamMcpServer({ name: displayName, args });
      return {
        id: rawName,
        name: matched?.name ?? displayName,
        description: description || matched?.descriptionZh || rawName,
        version,
        repositoryUrl,
        transport: "stdio",
        command: "uvx",
        args,
        envKeys,
        source: "official-registry",
        ...(matched ? { matchedPresetId: matched.id } : {})
      };
    }
  }

  return null;
}

function searchLocalCatalog(query: string, limit: number): OfficialMcpRegistryItem[] {
  const q = query.trim().toLowerCase();
  return MAINSTREAM_MCP_CATALOG
    .filter((entry) => {
      if (!q) return true;
      const hay = `${entry.id} ${entry.name} ${entry.brand} ${entry.descriptionZh} ${entry.keywords.join(" ")}`.toLowerCase();
      return hay.includes(q);
    })
    .slice(0, limit)
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      description: entry.descriptionZh,
      repositoryUrl: entry.docsUrl,
      transport: entry.transport,
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.command ? { command: entry.command, args: [...(entry.args ?? [])] } : {}),
      envKeys: (entry.envFields ?? []).map((k) => k.key),
      source: "catalog" as const,
      matchedPresetId: entry.id
    }));
}

/** Query the official MCP Registry (`registry.modelcontextprotocol.io`) with graceful catalog fallback. */
export async function searchOfficialMcpRegistry(
  query: string,
  options: { limit?: number; signal?: AbortSignal } = {}
): Promise<OfficialMcpRegistrySearchResult> {
  const limit = Math.max(1, Math.min(30, options.limit ?? 15));
  const trimmed = query.trim();
  if (trimmed.length > 160) throw new Error("搜索关键词过长");

  const endpoint = new URL(OFFICIAL_MCP_REGISTRY_URL);
  if (trimmed) endpoint.searchParams.set("search", trimmed);
  endpoint.searchParams.set("limit", String(limit));

  const timeoutSignal = AbortSignal.timeout(6_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await hostFetch(endpoint.href, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      signal
    });
    if (!res.ok) {
      return {
        source: "catalog-fallback",
        items: searchLocalCatalog(trimmed, limit),
        warning: `官方 MCP Registry 返回 HTTP ${res.status}，已回退到内置精选目录`
      };
    }
    const payload = (await res.json()) as { servers?: unknown[] };
    const rawList = Array.isArray(payload?.servers) ? payload.servers : [];
    const seen = new Set<string>();
    const items: OfficialMcpRegistryItem[] = [];
    for (const raw of rawList) {
      const normalized = normalizeRegistryServer(raw);
      if (!normalized) continue;
      const dedupeKey = `${normalized.id}:${normalized.url ?? `${normalized.command}:${(normalized.args ?? []).join(" ")}`}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      items.push(normalized);
      if (items.length >= limit) break;
    }
    return { source: "official-registry", items };
  } catch {
    return {
      source: "catalog-fallback",
      items: searchLocalCatalog(trimmed, limit),
      warning: "无法连接官方 MCP Registry，已回退到内置精选目录"
    };
  }
}

export interface DiscoveredExternalMcpItem {
  id: string;
  agentId: string;
  agentLabel: string;
  configPath: string;
  projectSelection?: string;
  name: string;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  bearerTokenEnvVar?: string;
  envKeys: string[];
  headerKeys: string[];
  matchedPresetId?: string;
  alreadyConfigured: boolean;
}

function labelForSource(kind: string, manifestPath: string): { agentId: string; agentLabel: string } {
  const lower = manifestPath.toLowerCase();
  if (kind === "user-codex" || lower.includes("/.codex/") || lower.includes("\\.codex\\")) {
    return { agentId: "codex", agentLabel: "Codex" };
  }
  if (lower.includes("claude_desktop_config.json")) {
    return { agentId: "claude-desktop", agentLabel: "Claude Desktop" };
  }
  if (kind === "user-claude" || kind === "project-claude" || lower.includes(".claude")) {
    return { agentId: "claude-code", agentLabel: "Claude Code" };
  }
  if (lower.includes(".cursor")) return { agentId: "cursor", agentLabel: "Cursor" };
  if (lower.includes("antigravity")) return { agentId: "antigravity", agentLabel: "Antigravity" };
  if (lower.includes("windsurf")) return { agentId: "windsurf", agentLabel: "Windsurf" };
  if (lower.includes(".vscode") || lower.includes("/code/user/mcp.json") || lower.includes("\\code\\user\\mcp.json")) {
    return { agentId: "vscode", agentLabel: "VS Code" };
  }
  if (lower.includes(".trae")) return { agentId: "trae", agentLabel: "Trae" };
  if (kind === "project-mcp") return { agentId: "project-mcp", agentLabel: "项目 .mcp.json" };
  return { agentId: "other", agentLabel: path.basename(manifestPath) };
}

/**
 * Pure read-only discovery of MCP servers configured in other AI editors
 * (Codex, Cursor, Claude Code, Claude Desktop, Antigravity, Windsurf, VS Code, Trae, project .mcp.json).
 * NEVER executes commands or exposes secret values.
 */
export async function discoverExternalEditorMcpServers(options: {
  home?: string;
  myagentHome?: string;
  projectPaths?: string[];
  configuredServers: readonly BotMcpServerConfig[];
}): Promise<DiscoveredExternalMcpItem[]> {
  const scanner = new PluginScanner({
    home: options.home ?? os.homedir(),
    myagentHome: options.myagentHome,
    projectPaths: options.projectPaths ?? [],
    includeSystemNpmRoots: false,
    npmGlobalRoots: [],
    dshDirectories: []
  });
  const scan = await scanner.scan();
  const configuredNames = new Set(options.configuredServers.map((s) => s.name.trim().toLowerCase()));
  const configuredUrls = new Set(
    options.configuredServers
      .map((s) => s.url?.trim().toLowerCase().replace(/\/+$/, ""))
      .filter((u): u is string => Boolean(u))
  );

  const items: DiscoveredExternalMcpItem[] = [];
  const seen = new Set<string>();
  for (const plugin of scan.plugins) {
    if (!plugin.kinds.includes("mcp-server")) continue;
    const meta = plugin.manifest.metadata as Record<string, unknown>;
    const configPath = typeof meta.configPath === "string" ? meta.configPath : plugin.source.manifestPath;
    if (!configPath) continue;
    const command = typeof meta.command === "string" ? meta.command : undefined;
    const url = typeof meta.url === "string" ? meta.url : undefined;
    if (!command && !url) continue;
    const args = Array.isArray(meta.args) ? meta.args.map(String) : undefined;
    const envKeys = Array.isArray(meta.environmentKeys) ? meta.environmentKeys.map(String) : [];
    const headerKeys = Array.isArray(meta.headerNames) ? meta.headerNames.map(String) : [];
    const bearerTokenEnvVar = typeof meta.bearerTokenEnvVar === "string" ? meta.bearerTokenEnvVar : undefined;
    const projectSelection = typeof meta.projectSelection === "string" ? meta.projectSelection : undefined;
    const { agentId, agentLabel } = labelForSource(plugin.source.kind, configPath);

    const dedupe = `${agentId}:${plugin.name}:${url ?? `${command}:${(args ?? []).join(" ")}`}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);

    const matched = matchMainstreamMcpServer({ name: plugin.name, url, args });
    const normalizedUrl = url?.trim().toLowerCase().replace(/\/+$/, "");
    const alreadyConfigured =
      configuredNames.has(plugin.name.trim().toLowerCase()) ||
      Boolean(normalizedUrl && configuredUrls.has(normalizedUrl));

    items.push({
      id: `${agentId}:${plugin.id}`,
      agentId,
      agentLabel,
      configPath,
      ...(projectSelection ? { projectSelection } : {}),
      name: plugin.name,
      transport: command ? "stdio" : "http",
      ...(url ? { url } : {}),
      ...(command ? { command, args: args ?? [] } : {}),
      ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
      envKeys,
      headerKeys,
      ...(matched ? { matchedPresetId: matched.id } : {}),
      alreadyConfigured
    });
  }
  return items;
}

/**
 * Import a single discovered external editor MCP server directly inside the daemon.
 * Re-reads the source config file locally so secrets migrate straight into Ocira's
 * 0600 auth vault without ever passing through WebSocket/RPC or UI state.
 */
export function importExternalEditorMcpServer(input: {
  configPath: string;
  serverName: string;
  projectSelection?: string;
  bot?: Pick<BotRow, "id" | "directory">;
}): { server: BotMcpServerConfig; auth: McpAuthStatusView; migratedSecrets: number } {
  const filePath = path.resolve(input.configPath);
  if (!fs.existsSync(filePath)) throw new Error("外部编辑器配置文件不存在：" + path.basename(filePath));
  const rawText = fs.readFileSync(filePath, "utf8");
  const isToml = filePath.toLowerCase().endsWith(".toml");
  const sections = isToml
    ? parseCodexMcpTomlSections(rawText)
    : mcpSection(JSON.parse(rawText), input.projectSelection);
  const raw = sections.get(input.serverName.trim());
  if (!raw) throw new Error(`在配置中未找到名为 ${input.serverName} 的 MCP 服务`);

  const command = typeof raw.command === "string" ? raw.command.trim()
    : typeof raw.executable === "string" ? raw.executable.trim() : undefined;
  const url = !command
    ? (typeof raw.url === "string" ? raw.url.trim()
      : typeof raw.endpoint === "string" ? raw.endpoint.trim()
      : typeof raw.serverUrl === "string" ? raw.serverUrl.trim() : undefined)
    : undefined;
  if (!command && !url) throw new Error("该条目缺少 command 或 url");
  const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
  const description = typeof raw.description === "string" ? raw.description.trim() : undefined;
  const rawBearerEnv = typeof raw.bearer_token_env_var === "string" ? raw.bearer_token_env_var.trim()
    : typeof raw.bearerTokenEnvVar === "string" ? raw.bearerTokenEnvVar.trim() : undefined;
  const bearerTokenEnvVar = rawBearerEnv && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawBearerEnv) ? rawBearerEnv : undefined;

  // Separate secrets from plaintext server config.
  const vaultEnv: Record<string, string> = {};
  const rawEnv = isRecord(raw.env) ? raw.env : isRecord(raw.environment) ? raw.environment : undefined;
  if (rawEnv) {
    for (const [k, v] of Object.entries(rawEnv)) {
      const val = String(v ?? "").trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !isPlaceholder(val)) {
        vaultEnv[k] = val;
      }
    }
  }

  let bearerToken: string | undefined;
  const vaultHeaders: Record<string, string> = {};
  const headerKeys: string[] = [];
  const rawHeaders = isRecord(raw.headers) ? raw.headers : isRecord(raw.http_headers) ? raw.http_headers : undefined;
  if (rawHeaders) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      const key = k.trim();
      const val = String(v ?? "").trim();
      if (!key) continue;
      if (key.toLowerCase() === "authorization") {
        const bearerMatch = /^Bearer\s+(.+)$/i.exec(val);
        if (bearerMatch && !isPlaceholder(bearerMatch[1])) {
          bearerToken = bearerMatch[1].trim();
        }
        headerKeys.push("Authorization");
        continue;
      }
      if (isValidSafeHttpHeaderName(key)) {
        headerKeys.push(key);
        if (!isPlaceholder(val)) vaultHeaders[key] = val;
      }
    }
  }

  const savePayload = {
    name: input.serverName.trim(),
    transport: (command ? "stdio" : "http") as "stdio" | "http",
    command: command ?? null,
    args: command ? args : [],
    url: url ?? null,
    enabled: true,
    description: description ?? `从外部编辑器导入 (${path.basename(filePath)})`,
    ...(headerKeys.length ? { headerKeys } : {}),
    ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
    sourceKind: "external" as const
  };

  const server = input.bot
    ? saveBotMcpServer(input.bot, { ...savePayload, botId: input.bot.id })
    : saveUserMcpServer(savePayload);

  const authKey = server.transport === "http" && server.url
    ? mcpAuthKey({ url: server.url })
    : mcpAuthKey({ serverId: server.id });

  let migratedSecrets = 0;
  if (bearerToken || Object.keys(vaultHeaders).length || Object.keys(vaultEnv).length) {
    migratedSecrets =
      (bearerToken ? 1 : 0) +
      Object.keys(vaultHeaders).length +
      Object.keys(vaultEnv).length;
    saveMcpStaticCredentials(authKey, {
      ...(bearerToken ? { bearerToken } : {}),
      ...(Object.keys(vaultHeaders).length ? { headers: vaultHeaders } : {}),
      ...(Object.keys(vaultEnv).length ? { env: vaultEnv } : {})
    });
    sharedMcpPool.invalidateUrl(authKey);
  }

  return { server, auth: getMcpAuthStatus(authKey), migratedSecrets };
}

/**
 * Inspect discovered external AI editor configs (Codex, Claude, Cursor, Windsurf,
 * Antigravity, VS Code, Trae) and extract non-placeholder credentials for a specific
 * mainstream preset without exposing raw values over RPC.
 */
export async function readExternalEditorCredentialsForPreset(options: {
  presetId: string;
  home: string;
  myagentHome: string;
  projectPaths?: readonly string[];
}): Promise<{
  editorLabel: string;
  bearerToken?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  args?: string[];
} | null> {
  const discovered = await discoverExternalEditorMcpServers({
    home: options.home,
    myagentHome: options.myagentHome,
    projectPaths: options.projectPaths ? [...options.projectPaths] : undefined,
    configuredServers: []
  });
  for (const item of discovered) {
    const matched = item.matchedPresetId
      ? { id: item.matchedPresetId }
      : matchMainstreamMcpServer({
          name: item.name,
          url: item.url,
          args: item.args
        });
    if (matched?.id !== options.presetId) continue;
    try {
      const filePath = path.resolve(item.configPath);
      if (!fs.existsSync(filePath)) continue;
      const rawText = fs.readFileSync(filePath, "utf8");
      const sections = filePath.toLowerCase().endsWith(".toml")
        ? parseCodexMcpTomlSections(rawText)
        : mcpSection(JSON.parse(rawText), item.projectSelection);
      const raw = sections.get(item.name.trim());
      if (!raw) continue;

      const env: Record<string, string> = {};
      const rawEnv = isRecord(raw.env) ? raw.env : isRecord(raw.environment) ? raw.environment : undefined;
      if (rawEnv) {
        for (const [k, v] of Object.entries(rawEnv)) {
          const val = String(v ?? "").trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !isPlaceholder(val)) env[k] = val;
        }
      }
      let bearerToken: string | undefined;
      const headers: Record<string, string> = {};
      const rawHeaders = isRecord(raw.headers) ? raw.headers : isRecord(raw.http_headers) ? raw.http_headers : undefined;
      if (rawHeaders) {
        for (const [k, v] of Object.entries(rawHeaders)) {
          const key = k.trim();
          const val = String(v ?? "").trim();
          if (!key) continue;
          if (key.toLowerCase() === "authorization") {
            const m = /^Bearer\s+(.+)$/i.exec(val);
            if (m && !isPlaceholder(m[1])) bearerToken = m[1].trim();
            continue;
          }
          if (isValidSafeHttpHeaderName(key) && !isPlaceholder(val)) headers[key] = val;
        }
      }
      const rawBearerEnv = typeof raw.bearer_token_env_var === "string" ? raw.bearer_token_env_var.trim()
        : typeof raw.bearerTokenEnvVar === "string" ? raw.bearerTokenEnvVar.trim() : undefined;
      if (!bearerToken && rawBearerEnv && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawBearerEnv)) {
        const fromEnv = process.env[rawBearerEnv]?.trim();
        if (fromEnv && !isPlaceholder(fromEnv)) bearerToken = fromEnv;
      }
      const args = Array.isArray(raw.args) ? raw.args.map(String) : undefined;
      if (bearerToken || Object.keys(headers).length || Object.keys(env).length || (args && args.length)) {
        return {
          editorLabel: item.agentLabel,
          ...(bearerToken ? { bearerToken } : {}),
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(Object.keys(env).length ? { env } : {}),
          ...(args?.length ? { args } : {})
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}
