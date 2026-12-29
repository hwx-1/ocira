import type { BotMcpServerConfig, SaveBotMcpServerInput } from "@myagent/protocol-sdk";
import type { McpToolDescriptor } from "./types.js";

export interface McpGrantPresetConfig {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly summary: string;
}

// Fixed, reviewed presets that a turn may ask the local user to configure and
// connect. The model can only pick a preset key; it can never supply commands,
// URLs, or credentials.
export const MCP_GRANT_PRESETS = {
  "figma-remote": {
    name: "Figma",
    transport: "stdio",
    command: "npx",
    args: ["-y", "mcp-remote@0.1.38", "https://mcp.figma.com/mcp"],
    summary: "自动配置并连接 Figma 远程 MCP（支持 use_figma 写入画布，首次使用将在浏览器打开登录授权）"
  },
  "figma-desktop": {
    name: "Figma Desktop",
    transport: "http",
    url: "http://127.0.0.1:3845/mcp",
    summary: "自动配置并连接 Figma 桌面端 MCP（只读，需要本机 Figma 已开启桌面服务）"
  }
} as const satisfies Record<string, McpGrantPresetConfig>;

export type McpGrantPreset = keyof typeof MCP_GRANT_PRESETS;

export function mcpPresetDetail(preset: McpGrantPresetConfig): string {
  return preset.transport === "stdio" && preset.command
    ? JSON.stringify([preset.command, ...(preset.args ?? [])])
    : preset.url ?? "";
}

export function mcpPresetSaveInput(preset: McpGrantPresetConfig, botId = ""): SaveBotMcpServerInput {
  return {
    botId,
    name: preset.name,
    transport: preset.transport,
    ...(preset.transport === "stdio"
      ? { command: preset.command ?? null, args: [...(preset.args ?? [])] }
      : { url: preset.url ?? null }),
    enabled: true
  };
}

export function isFigmaMcpServer(server: Pick<BotMcpServerConfig, "name" | "url" | "args">): boolean {
  if (/figma/i.test(server.name)) return true;
  if (server.url && /mcp\.figma\.com|127\.0\.0\.1:3845\/mcp|localhost:3845\/mcp/i.test(server.url)) return true;
  if (server.args?.some(arg => /mcp\.figma\.com|figma/i.test(arg))) return true;
  return false;
}

export function hasFigmaMcp(
  servers: readonly Pick<BotMcpServerConfig, "name" | "url" | "args">[],
  sharedTools: readonly Pick<McpToolDescriptor, "serverName" | "name">[]
): boolean {
  return servers.some(isFigmaMcpServer) || sharedTools.some(item => /figma/i.test(item.serverName) || /figma/i.test(item.name));
}

export function needsFigmaMcpGrant(
  request: string,
  servers: readonly Pick<BotMcpServerConfig, "name" | "url" | "args">[],
  sharedTools: readonly Pick<McpToolDescriptor, "serverName" | "name">[]
): boolean {
  if (hasFigmaMcp(servers, sharedTools)) return false;
  return /figma/i.test(request);
}
