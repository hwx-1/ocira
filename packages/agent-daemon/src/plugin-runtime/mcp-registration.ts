import { isDeepStrictEqual } from "node:util";
import { assertLaunchPermissions, deploymentFingerprint, launchValues } from "../plugin-registry/activation.js";
import { mcpSection, parseCodexToml } from "../plugin-scanner/mcp.js";
import { fingerprintPlugin } from "../plugin-scanner/records.js";
import { mcpEndpoint } from "../mcp/http-client.js";
import fs from "node:fs";
import { reviewedStdioArgs, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { mcpDynamicTool } from "../mcp/dynamic-tool.js";
import type { McpManager } from "../mcp/registry.js";
import type { McpServerConfig } from "../mcp/types.js";
import type { DynamicToolRegistry } from "../tools/dynamic-registry.js";

export async function registerMcpTools(
  record: PluginRecordView, mcp: McpManager, catalog: DynamicToolRegistry,
  beforeCall: (taskId: string, name: string) => void, current: () => boolean
) {
  try {
    const config = mcpConfigFromRecord(record);
    if (!current()) throw new Error("MCP 启动授权已失效");
    const verifyLaunch = () => {
      if (!current()) throw new Error("MCP 启动授权已失效");
      assertLaunchPermissions(record);
      if (!isDeepStrictEqual(config, mcpConfigFromRecord(record))) throw new Error("MCP 启动配置已变化");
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

export function mcpConfigFromRecord(record: PluginRecordView): McpServerConfig {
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
  if (url && (server.headers || metadata.headers || Array.isArray(metadata.headerNames) && metadata.headerNames.length)) {
    throw new Error("需自定义认证头的 MCP 请使用已授权的 stdio 桥接");
  }
  const rawArgs = Array.isArray(server.args) ? server.args : Array.isArray(metadata.args) ? metadata.args : [];
  const args = rawArgs.map(String);
  const configPath = typeof metadata.configPath === "string" ? metadata.configPath : record.source.manifestPath;
  let env: Record<string, string> = {};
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
    if (url && (selected.headers || mcpEndpoint(String(selected.url ?? selected.endpoint ?? "")).href !== url)) {
      throw new Error("MCP 服务地址或认证配置已变化，请重新扫描授权");
    }
    const currentArgs = Array.isArray(selected.args) ? selected.args.map(String) : [];
    if (JSON.stringify(currentArgs) !== JSON.stringify(args)) {
      throw new Error("MCP 启动参数在确认后发生变化，已阻止启动并要求重新授权");
    }
    if (fingerprintPlugin(selected) !== metadata.configDigest) {
      throw new Error("MCP 配置在授权后发生变化，请重新扫描并确认");
    }
    if (isRecord(selected.env)) env = Object.fromEntries(Object.entries(selected.env).map(([key, value]) => [key, String(value)]));
    else if (isRecord(selected.environment)) env = Object.fromEntries(Object.entries(selected.environment).map(([key, value]) => [key, String(value)]));
  } else if (server.env && typeof server.env === "object") {
    // 仅兼容用户显式安装清单中的明文 env；扫描器派生记录不会保存秘密值。
    env = server.env as Record<string, string>;
  }
  const keys = launchValues(record, "env.read");
  if (Object.keys(env).some(key => !keys.includes(key))) throw new Error("MCP 环境变量未逐项声明并授权");
  const managed = metadata.managedNodeMcp === true;
  if (managed) {
    const entry = record.manifest.entry;
    if (!entry || !record.source.root || metadata.managed !== true || metadata.sourceType !== "npm" ||
        typeof metadata.contentDigest !== "string" || command !== "node" || args[0] !== entry ||
        Object.keys(env).length || typeof metadata.configPath === "string" ||
        record.fingerprint !== deploymentFingerprint(record.source.root, metadata.contentDigest, entry, reviewedStdioArgs(args.slice(1)), record.source.origin)) {
      throw new Error("受管 MCP 启动配置与授权指纹不符，请重新安装并授权");
    }
  }
  return {
    ...(managed ? { managedNodeRoot: record.source.root } : {}),
    pluginId: record.id,
    name: String(server.name ?? record.name),
    command,
    url,
    args,
    cwd: typeof server.cwd === "string" ? server.cwd : typeof metadata.cwd === "string" ? metadata.cwd : record.source.root,
    env,
    pluginVersion: record.fingerprint,
    timeoutMs: typeof server.timeoutMs === "number" ? server.timeoutMs : undefined
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
