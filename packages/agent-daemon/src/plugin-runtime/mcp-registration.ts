import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertLaunchPermissions, deploymentFingerprint, launchValues } from "../plugin-registry/activation.js";
import { mcpSection, parseCodexToml } from "../plugin-scanner/mcp.js";
import { fingerprintPlugin } from "../plugin-scanner/records.js";
import { mcpEndpoint } from "../mcp/http-client.js";
import {
  isValidSafeHttpHeaderName,
  mcpAuthKey,
  readMcpConfigValues,
  resolveMcpStdioEnv
} from "../mcp/oauth-store.js";
import fs from "node:fs";
import { reviewedStdioArgs, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { mcpDynamicTool } from "../mcp/dynamic-tool.js";
import type { McpManager } from "../mcp/registry.js";
import type { McpServerConfig } from "../mcp/types.js";
import type { DynamicToolRegistry } from "../tools/dynamic-registry.js";

const EXTERNAL_CLI_RUNNERS = new Set([
  "npx", "npx.cmd",
  "uvx", "uvx.exe",
  "uv", "uv.exe",
  "bunx", "bunx.exe",
  "pnpx", "pnpx.cmd",
  "pnpm", "pnpm.cmd",
  "npm", "npm.cmd",
  "yarn", "yarn.cmd",
  "docker", "docker.exe",
  "podman", "podman.exe",
  "deno", "deno.exe",
  "bun", "bun.exe",
  "python", "python.exe",
  "python3", "python3.exe"
]);

function isExternalCliCommand(command: string): boolean {
  const base = path.basename(command).toLowerCase();
  return EXTERNAL_CLI_RUNNERS.has(base);
}

export async function registerMcpTools(
  record: PluginRecordView,
  mcp: McpManager,
  catalog: DynamicToolRegistry,
  beforeCall: (taskId: string, name: string) => void,
  current: () => boolean,
  options?: {
    openBrowser?: (info: { serverName: string; url: string; endpoint: string }) => void | Promise<void>;
  }
) {
  try {
    const config = mcpConfigFromRecord(record, options);
    if (!current()) throw new Error("MCP 启动授权已失效");
    const verifyLaunch = () => {
      if (!current()) throw new Error("MCP 启动授权已失效");
      assertLaunchPermissions(record);
      const latest = mcpConfigFromRecord(record, options);
      // Compare deterministic structural fields (excluding callback function identity).
      const stripFns = (c: McpServerConfig) => {
        const { openBrowser: _ob, onDeviceCode: _dc, current: _cur, verifyLaunch: _vl, ...rest } = c;
        return rest;
      };
      if (!isDeepStrictEqual(stripFns(config), stripFns(latest))) throw new Error("MCP 启动配置已变化");
    };
    const tools = await mcp.startServer({ ...config, current, verifyLaunch });
    if (!current()) throw new Error("MCP 发现期间授权已失效");
    catalog.replace(record.id, tools.map(tool => mcpDynamicTool(mcp, tool, beforeCall)));
  } catch (error) {
    // Roll back incomplete discovery. A concurrent start belongs to another sync.
    if (mcp.status(record.id)?.status !== "starting") {
      catalog.unregisterByPlugin(record.id);
      mcp.stopServer(record.id);
    }
    throw error;
  }
}

export function mcpConfigFromRecord(
  record: PluginRecordView,
  options?: {
    openBrowser?: (info: { serverName: string; url: string; endpoint: string }) => void | Promise<void>;
  }
): McpServerConfig {
  const metadata = record.manifest.metadata as Record<string, unknown>;
  const server = (metadata.mcpServer ?? metadata.server ?? {}) as Record<string, unknown>;
  const command = String(server.command ?? metadata.command ?? "");
  const url = command ? undefined : mcpEndpoint(String(server.url ?? metadata.url ?? "")).href;
  if (command && !launchValues(record, "process.spawn").includes(command)) {
    throw new Error("MCP 实际命令未在当前版本声明并授权");
  }
  if (url && !launchValues(record, "network").includes(new URL(url).host)) {
    throw new Error("HTTP MCP 主机尚未授权，请重新扫描插件并确认网络权限");
  }
  const rawArgs = Array.isArray(server.args) ? server.args : Array.isArray(metadata.args) ? metadata.args : [];
  const baseArgs = rawArgs.map(String);
  const configPath = typeof metadata.configPath === "string" ? metadata.configPath : record.source.manifestPath;
  let fileEnv: Record<string, string> = {};
  const customHeaders: Record<string, string> = {};
  let bearerTokenEnvVar: string | undefined =
    typeof server.bearerTokenEnvVar === "string"
      ? server.bearerTokenEnvVar
      : typeof metadata.bearerTokenEnvVar === "string"
        ? metadata.bearerTokenEnvVar
        : undefined;

  if (configPath && typeof metadata.configPath === "string") {
    if (!metadata.configDigest) throw new Error("旧版 MCP 登记缺少配置摘要，请重新扫描授权");
    if (!fs.existsSync(configPath)) throw new Error("MCP 配置文件已删除，请重新扫描");
    const file = fs.readFileSync(configPath, "utf8");
    const project = typeof metadata.projectSelection === "string" ? metadata.projectSelection : undefined;
    const toml = configPath.toLowerCase().endsWith(".toml");
    const sections = toml ? new Map<string, Record<string, unknown>>() : mcpSection(JSON.parse(file), project);
    if (toml) parseCodexToml(file, sections);
    const selected = sections.get(record.name);
    if (!selected) throw new Error("原 MCP 配置中的 server 已消失，请重新扫描");
    if (String(selected.command ?? selected.executable ?? "") !== command) {
      throw new Error("MCP 启动命令在确认后发生变化，已阻止启动并要求重新授权");
    }
    if (url && mcpEndpoint(String(selected.url ?? selected.endpoint ?? selected.serverUrl ?? "")).href !== url) {
      throw new Error("MCP 服务地址在确认后发生变化，请重新扫描授权");
    }
    const currentArgs = Array.isArray(selected.args) ? selected.args.map(String) : [];
    if (JSON.stringify(currentArgs) !== JSON.stringify(baseArgs)) {
      throw new Error("MCP 启动参数在确认后发生变化，已阻止启动并要求重新授权");
    }
    if (fingerprintPlugin(selected) !== metadata.configDigest) {
      throw new Error("MCP 配置在授权后发生变化，请重新扫描并确认");
    }
    if (isRecord(selected.env)) {
      fileEnv = Object.fromEntries(Object.entries(selected.env).map(([key, value]) => [key, String(value)]));
    } else if (isRecord(selected.environment)) {
      fileEnv = Object.fromEntries(Object.entries(selected.environment).map(([key, value]) => [key, String(value)]));
    }
    // Extract custom HTTP headers & Codex env_http_headers / bearer_token_env_var from verified config.
    const rawHeaders = isRecord(selected.headers)
      ? selected.headers
      : isRecord(selected.http_headers)
        ? selected.http_headers
        : undefined;
    if (url && rawHeaders) {
      for (const [k, v] of Object.entries(rawHeaders)) {
        const key = k.trim();
        const val = String(v ?? "").trim();
        if (!key || !val || /[\0\r\n]/.test(val)) continue;
        if (key.toLowerCase() === "authorization" || isValidSafeHttpHeaderName(key)) {
          customHeaders[key] = val;
        }
      }
    }
    const rawBearerEnv =
      typeof selected.bearer_token_env_var === "string"
        ? selected.bearer_token_env_var.trim()
        : typeof selected.bearerTokenEnvVar === "string"
          ? selected.bearerTokenEnvVar.trim()
          : undefined;
    if (rawBearerEnv) bearerTokenEnvVar = rawBearerEnv;

    const approvedEnvKeys = launchValues(record, "env.read");
    if (url && isRecord(selected.env_http_headers)) {
      for (const [headerName, envVarRaw] of Object.entries(selected.env_http_headers)) {
        const envVar = String(envVarRaw ?? "").trim();
        if (!envVar || !approvedEnvKeys.includes(envVar)) {
          throw new Error("MCP env_http_headers 引用的环境变量未声明并授权");
        }
        const envVal = process.env[envVar];
        if (envVal && !/[\0\r\n]/.test(envVal) && (headerName.toLowerCase() === "authorization" || isValidSafeHttpHeaderName(headerName))) {
          customHeaders[headerName.trim()] = envVal.trim();
        }
      }
    }
  } else if (server.env && typeof server.env === "object") {
    // 仅兼容用户显式安装清单中的明文 env；扫描器派生记录不会保存秘密值。
    fileEnv = server.env as Record<string, string>;
  }

  const approvedEnvKeys = launchValues(record, "env.read");
  if (Object.keys(fileEnv).some(key => !approvedEnvKeys.includes(key))) {
    throw new Error("MCP 环境变量未逐项声明并授权");
  }
  if (bearerTokenEnvVar && !approvedEnvKeys.includes(bearerTokenEnvVar)) {
    throw new Error("MCP bearer_token_env_var 未在当前版本声明并授权");
  }

  const managed = metadata.managedNodeMcp === true;
  if (managed) {
    const entry = record.manifest.entry;
    if (!entry || !record.source.root || metadata.managed !== true || metadata.sourceType !== "npm" ||
        typeof metadata.contentDigest !== "string" || command !== "node" || baseArgs[0] !== entry ||
        Object.keys(fileEnv).length || typeof metadata.configPath === "string" ||
        record.fingerprint !== deploymentFingerprint(record.source.root, metadata.contentDigest, entry, reviewedStdioArgs(baseArgs.slice(1)), record.source.origin)) {
      throw new Error("受管 MCP 启动配置与授权指纹不符，请重新安装并授权");
    }
  }

  // Merge user-configured 0600 vault secrets & declarative configSchema values.
  const vaultEnv = resolveMcpStdioEnv(undefined, record.id);
  const env: Record<string, string> = { ...fileEnv, ...vaultEnv };
  const args = [...baseArgs];
  const configSchema = record.manifest.configSchema ?? [];
  if (configSchema.length > 0) {
    const pluginKey = mcpAuthKey({ pluginId: record.id });
    const configVals = readMcpConfigValues(pluginKey);
    for (const field of configSchema) {
      const rawVal = (field.type === "secret" ? vaultEnv[field.envKey ?? field.key] : undefined)
        ?? configVals[field.key]
        ?? (field.defaultValue !== undefined ? String(field.defaultValue) : undefined);
      const value = rawVal !== undefined ? String(rawVal).trim() : undefined;
      if (!value) continue;
      if (field.envKey && /^[A-Za-z_][A-Za-z0-9_]*$/.test(field.envKey)) {
        env[field.envKey] = value;
      }
      if (url && field.headerName && (field.headerName.toLowerCase() === "authorization" || isValidSafeHttpHeaderName(field.headerName))) {
        customHeaders[field.headerName] = value;
      }
      if (field.argFlag && !managed) {
        args.push(field.argFlag, value);
      }
    }
  }

  const serverName = String(server.name ?? record.name);
  const useHostProcess = Boolean(command && !managed && isExternalCliCommand(command));

  return {
    ...(managed ? { managedNodeRoot: record.source.root } : {}),
    ...(useHostProcess ? { hostProcess: true } : {}),
    pluginId: record.id,
    name: serverName,
    command,
    url,
    args,
    cwd: typeof server.cwd === "string" ? server.cwd : typeof metadata.cwd === "string" ? metadata.cwd : record.source.root,
    env,
    ...(url ? { useAuthStore: true } : {}),
    ...(url && bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
    ...(url && Object.keys(customHeaders).length ? { headers: customHeaders } : {}),
    ...(url && options?.openBrowser
      ? {
          openBrowser: async (authUrl: string) => {
            await options.openBrowser!({ serverName, url: authUrl, endpoint: url });
          }
        }
      : {}),
    pluginVersion: record.fingerprint,
    timeoutMs:
      typeof server.timeoutMs === "number"
        ? server.timeoutMs
        : useHostProcess
          ? 120_000
          : url && options?.openBrowser
            ? 200_000
            : undefined
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
