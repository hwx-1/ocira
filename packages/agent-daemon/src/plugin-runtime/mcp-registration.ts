import fs from "node:fs";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { mcpDynamicTool } from "../mcp/dynamic-tool.js";
import type { McpManager } from "../mcp/registry.js";
import type { McpServerConfig } from "../mcp/types.js";
import type { DynamicToolRegistry } from "../tools/dynamic-registry.js";

export async function registerMcpTools(
  record: PluginRecordView, mcp: McpManager, catalog: DynamicToolRegistry,
  beforeCall: (taskId: string, name: string) => void
) {
  try {
    const tools = await mcp.startServer(mcpConfigFromRecord(record));
    catalog.unregisterByPlugin(record.id);
    for (const tool of tools) catalog.register(mcpDynamicTool(mcp, tool, beforeCall));
  } catch (error) {
    // Roll back incomplete discovery. A concurrent start belongs to another sync.
    if (mcp.status(record.id)?.status !== "starting") {
      catalog.unregisterByPlugin(record.id);
      mcp.stopServer(record.id);
    }
    throw error;
  }
}

function mcpConfigFromRecord(record: PluginRecordView): McpServerConfig {
  const metadata = record.manifest.metadata as Record<string, unknown>;
  const server = (metadata.mcpServer ?? metadata.server ?? {}) as Record<string, unknown>;
  const command = String(server.command ?? metadata.command ?? "");
  if (!command) throw new Error("MCP 配置缺少 command（HTTP/SSE 尚未在 stdio 管理器中实现）");
  const rawArgs = Array.isArray(server.args) ? server.args : Array.isArray(metadata.args) ? metadata.args : [];
  const args = rawArgs.map(String);
  const configPath = typeof metadata.configPath === "string" ? metadata.configPath : record.source.manifestPath;
  let env: Record<string, string> = {};
  if (configPath && fs.existsSync(configPath) && configPath.toLowerCase().endsWith(".json")) {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const servers = (raw.mcpServers ?? raw.servers ?? (isRecord(raw.mcp) && raw.mcp.servers)) as Record<string, unknown> | undefined;
    const selected = servers?.[record.name] as Record<string, unknown> | undefined;
    if (!selected) throw new Error("原 MCP 配置中的 server 已消失，请重新扫描");
    if (String(selected.command ?? selected.executable ?? "") !== command) {
      throw new Error("MCP 启动命令在确认后发生变化，已阻止启动并要求重新授权");
    }
    const currentArgs = Array.isArray(selected.args) ? selected.args.map(String) : [];
    if (JSON.stringify(currentArgs) !== JSON.stringify(args)) {
      throw new Error("MCP 启动参数在确认后发生变化，已阻止启动并要求重新授权");
    }
    if (isRecord(selected.env)) env = Object.fromEntries(Object.entries(selected.env).map(([key, value]) => [key, String(value)]));
    else if (isRecord(selected.environment)) env = Object.fromEntries(Object.entries(selected.environment).map(([key, value]) => [key, String(value)]));
  } else if (server.env && typeof server.env === "object") {
    // 仅兼容用户显式安装清单中的明文 env；扫描器派生记录不会保存秘密值。
    env = server.env as Record<string, string>;
  }
  return {
    pluginId: record.id,
    name: String(server.name ?? record.name),
    command,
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
