import {
  MAINSTREAM_MCP_CATALOG,
  matchMainstreamMcpServer,
  type BotMcpServerConfig,
  type MainstreamMcpEntry,
  type SaveBotMcpServerInput
} from "@myagent/protocol-sdk";
import type { McpToolDescriptor } from "./types.js";

export interface McpGrantPresetConfig {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly summary: string;
  readonly brand?: string;
}

const AUTO_GRANTABLE_ENTRIES = MAINSTREAM_MCP_CATALOG.filter((entry) => entry.autoGrantable);

function toGrantPreset(entry: MainstreamMcpEntry): McpGrantPresetConfig {
  return {
    name: entry.name,
    transport: entry.transport,
    ...(entry.command ? { command: entry.command } : {}),
    ...(entry.args ? { args: entry.args } : {}),
    ...(entry.url ? { url: entry.url } : {}),
    summary: entry.grantSummary,
    brand: entry.brand
  };
}

// Fixed, reviewed presets that a turn may ask the local user to configure and
// connect. The model can only pick a preset key; it can never supply commands,
// URLs, or credentials.
export const MCP_GRANT_PRESETS = Object.fromEntries(
  AUTO_GRANTABLE_ENTRIES.map((entry) => [entry.id, toGrantPreset(entry)])
) as Record<McpGrantPreset, McpGrantPresetConfig>;

export type McpGrantPreset =
  | "figma-remote"
  | "figma-desktop"
  | "canva"
  | "github"
  | "linear"
  | "atlassian"
  | "sentry"
  | "context7"
  | "deepwiki"
  | "microsoft-learn"
  | "git"
  | "notion"
  | "slack"
  | "asana"
  | "zapier"
  | "supabase"
  | "cloudflare"
  | "vercel"
  | "neon"
  | "playwright"
  | "chrome-devtools"
  | "exa"
  | "fetch"
  | "stripe"
  | "paypal"
  | "posthog"
  | "huggingface"
  | "sequential-thinking"
  | "filesystem"
  | "memory";

export const MCP_GRANT_PRESET_KEYS = Object.keys(MCP_GRANT_PRESETS) as [McpGrantPreset, ...McpGrantPreset[]];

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

const PRESET_DETECTION_RULES: ReadonlyArray<{
  readonly presets: readonly McpGrantPreset[];
  readonly brandPattern: RegExp;
  readonly directPattern?: RegExp;
}> = [
  { presets: ["figma-remote", "figma-desktop"], brandPattern: /\bfigma\b/i, directPattern: /\bfigma\b/i },
  { presets: ["canva"], brandPattern: /\bcanva\b|可画/i, directPattern: /(?:用|打开|连接|设计)\s*(?:canva|可画)|\bcanva\s+mcp\b/i },
  { presets: ["github"], brandPattern: /\bgithub\b/i, directPattern: /\bgithub\s+mcp\b|(?:用|连)\s*github\s*mcp/i },
  { presets: ["linear"], brandPattern: /\blinear\b/i, directPattern: /\blinear\s+(?:issue|ticket|project|mcp)\b|(?:用|查|连|打开)\s*linear/i },
  { presets: ["atlassian"], brandPattern: /\b(?:atlassian|jira|confluence)\b/i, directPattern: /\b(?:jira|confluence)\s+(?:issue|ticket|page|doc|mcp)\b|(?:用|查|连)\s*(?:jira|confluence)/i },
  { presets: ["sentry"], brandPattern: /\bsentry\b/i, directPattern: /\bsentry\s+(?:issue|error|event|mcp)\b|(?:用|查|连)\s*sentry/i },
  { presets: ["context7"], brandPattern: /\bcontext7\b/i, directPattern: /\bcontext7\b/i },
  { presets: ["deepwiki"], brandPattern: /\bdeepwiki\b/i, directPattern: /\bdeepwiki\b/i },
  { presets: ["microsoft-learn"], brandPattern: /microsoft\s*learn|微软官方文档/i },
  { presets: ["git"], brandPattern: /\bgit\s+mcp\b|mcp[- ]server[- ]git/i, directPattern: /\bgit\s+mcp\b|mcp[- ]server[- ]git/i },
  { presets: ["notion"], brandPattern: /\bnotion\b/i, directPattern: /\bnotion\s+(?:page|doc|db|database|mcp)\b|(?:用|查|连|写|读)\s*notion/i },
  { presets: ["slack"], brandPattern: /\bslack\b/i, directPattern: /\bslack\s+mcp\b|(?:用|连)\s*slack\s*mcp/i },
  { presets: ["asana"], brandPattern: /\basana\b/i, directPattern: /\basana\s+mcp\b|(?:用|连)\s*asana\s*mcp/i },
  { presets: ["zapier"], brandPattern: /\bzapier\b/i },
  { presets: ["supabase"], brandPattern: /\bsupabase\b/i, directPattern: /\bsupabase\s+mcp\b|(?:用|连)\s*supabase/i },
  { presets: ["cloudflare"], brandPattern: /\bcloudflare\b/i, directPattern: /\bcloudflare\s+mcp\b|(?:用|连)\s*cloudflare/i },
  { presets: ["vercel"], brandPattern: /\bvercel\b/i, directPattern: /\bvercel\s+mcp\b|(?:用|连)\s*vercel/i },
  { presets: ["neon"], brandPattern: /\bneon\b/i },
  { presets: ["playwright"], brandPattern: /\bplaywright\b/i, directPattern: /playwright\s*mcp|@playwright\/mcp/i },
  { presets: ["chrome-devtools"], brandPattern: /chrome[\s-]*devtools/i, directPattern: /chrome[\s-]*devtools[\s-]*mcp/i },
  { presets: ["exa"], brandPattern: /\bexa\b/i },
  { presets: ["fetch"], brandPattern: /\bfetch\s+mcp\b|mcp[- ]server[- ]fetch/i, directPattern: /\bfetch\s+mcp\b|mcp[- ]server[- ]fetch/i },
  { presets: ["stripe"], brandPattern: /\bstripe\b/i, directPattern: /\bstripe\s+mcp\b|(?:用|查|连)\s*stripe/i },
  { presets: ["paypal"], brandPattern: /\bpaypal\b/i },
  { presets: ["posthog"], brandPattern: /\bposthog\b/i },
  { presets: ["huggingface"], brandPattern: /hugging\s*face/i },
  { presets: ["sequential-thinking"], brandPattern: /sequential[\s-]*thinking/i, directPattern: /sequential[\s-]*thinking/i },
  { presets: ["filesystem"], brandPattern: /\bfilesystem\b|文件系统\s*mcp/i, directPattern: /\bfilesystem\s*mcp\b|文件系统\s*mcp/i },
  { presets: ["memory"], brandPattern: /\bmemory\s+mcp\b|server[- ]memory/i, directPattern: /\bmemory\s+mcp\b|server[- ]memory/i }
];

const MCP_CONTEXT_RE = /\bmcp\b|mcp\s*服务|mcp\s*工具|连接器/i;

export function hasConfiguredMcpPreset(
  presetId: McpGrantPreset,
  servers: readonly Pick<BotMcpServerConfig, "name" | "url" | "args">[],
  sharedTools: readonly Pick<McpToolDescriptor, "serverName" | "name">[]
): boolean {
  if (presetId === "figma-remote" || presetId === "figma-desktop") {
    return hasFigmaMcp(servers, sharedTools);
  }
  const preset = MCP_GRANT_PRESETS[presetId];
  if (!preset) return false;
  if (servers.some((server) => matchMainstreamMcpServer(server)?.id === presetId)) return true;
  const brand = preset.brand ?? presetId;
  const pattern = new RegExp(`(?:^|[^a-z0-9])${brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`, "i");
  return (
    servers.some((server) => pattern.test(server.name)) ||
    sharedTools.some((item) => pattern.test(item.serverName) || pattern.test(item.name))
  );
}

/** Detect unconfigured mainstream MCP grant presets explicitly requested in a turn.
 * Keeps casual chats clean while enabling 1-click auto-configuration for mainstream MCPs. */
export function detectRequestedMcpPresets(
  request: string,
  servers: readonly Pick<BotMcpServerConfig, "name" | "url" | "args">[],
  sharedTools: readonly Pick<McpToolDescriptor, "serverName" | "name">[]
): McpGrantPreset[] {
  const hasMcpContext = MCP_CONTEXT_RE.test(request);
  const found: McpGrantPreset[] = [];
  for (const rule of PRESET_DETECTION_RULES) {
    const matched = rule.directPattern?.test(request) || (hasMcpContext && rule.brandPattern.test(request));
    if (!matched) continue;
    for (const presetId of rule.presets) {
      if (!found.includes(presetId) && !hasConfiguredMcpPreset(presetId, servers, sharedTools)) {
        found.push(presetId);
      }
    }
  }
  return found;
}

export function mentionsAnyMcpIntent(request: string): boolean {
  return MCP_CONTEXT_RE.test(request) || /\b(?:figma|context7|deepwiki)\b/i.test(request);
}

const SETUP_CONNECTOR_RULES: ReadonlyArray<{
  readonly presetId: string;
  readonly pattern: RegExp;
}> = [
  { presetId: "feishu", pattern: /\bfeishu\b|\blark\b|飞书/i },
  { presetId: "amap", pattern: /\bamap\b|高德/i },
  { presetId: "postgres", pattern: /\bpostgres(?:ql)?\b/i },
  { presetId: "mongodb", pattern: /\bmongo(?:db)?\b/i },
  { presetId: "tavily", pattern: /\btavily\b/i },
  { presetId: "brave-search", pattern: /\bbrave\s+search\b/i },
  { presetId: "firecrawl", pattern: /\bfirecrawl\b/i }
];

/**
 * Detect an unconfigured credentialed/config-required mainstream MCP explicitly requested
 * with MCP intent (e.g. "用 GitHub MCP" / "连接飞书 MCP"), so chat can surface a 1-click
 * connector jump card directly to that preset's zero-param setup dialog.
 */
export function detectRequestedSetupMcpPreset(
  request: string,
  servers: readonly Pick<BotMcpServerConfig, "name" | "url" | "args">[],
  sharedTools: readonly Pick<McpToolDescriptor, "serverName" | "name">[]
): MainstreamMcpEntry | undefined {
  if (!MCP_CONTEXT_RE.test(request)) return undefined;
  for (const rule of SETUP_CONNECTOR_RULES) {
    if (!rule.pattern.test(request)) continue;
    const entry = MAINSTREAM_MCP_CATALOG.find((item) => item.id === rule.presetId);
    if (!entry) continue;
    const configured =
      servers.some((s) => matchMainstreamMcpServer(s)?.id === entry.id || rule.pattern.test(s.name)) ||
      sharedTools.some((t) => rule.pattern.test(t.serverName) || rule.pattern.test(t.name));
    if (!configured) return entry;
  }
  return undefined;
}
