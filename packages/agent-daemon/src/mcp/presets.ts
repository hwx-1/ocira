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
  | "linear"
  | "atlassian"
  | "sentry"
  | "context7"
  | "deepwiki"
  | "microsoft-learn"
  | "git"
  | "notion"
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
  { presets: ["canva"], brandPattern: /\bcanva\b|可画/i },
  { presets: ["linear"], brandPattern: /\blinear\b/i },
  { presets: ["atlassian"], brandPattern: /\b(?:atlassian|jira|confluence)\b/i },
  { presets: ["sentry"], brandPattern: /\bsentry\b/i },
  { presets: ["context7"], brandPattern: /\bcontext7\b/i, directPattern: /\bcontext7\b/i },
  { presets: ["deepwiki"], brandPattern: /\bdeepwiki\b/i, directPattern: /\bdeepwiki\b/i },
  { presets: ["microsoft-learn"], brandPattern: /microsoft\s*learn|微软官方文档/i },
  { presets: ["git"], brandPattern: /\bgit\s+mcp\b|mcp[- ]server[- ]git/i, directPattern: /\bgit\s+mcp\b|mcp[- ]server[- ]git/i },
  { presets: ["notion"], brandPattern: /\bnotion\b/i },
  { presets: ["zapier"], brandPattern: /\bzapier\b/i },
  { presets: ["supabase"], brandPattern: /\bsupabase\b/i },
  { presets: ["cloudflare"], brandPattern: /\bcloudflare\b/i },
  { presets: ["vercel"], brandPattern: /\bvercel\b/i },
  { presets: ["neon"], brandPattern: /\bneon\b/i },
  { presets: ["playwright"], brandPattern: /\bplaywright\b/i, directPattern: /playwright\s*mcp|@playwright\/mcp/i },
  { presets: ["chrome-devtools"], brandPattern: /chrome[\s-]*devtools/i, directPattern: /chrome[\s-]*devtools[\s-]*mcp/i },
  { presets: ["exa"], brandPattern: /\bexa\b/i },
  { presets: ["fetch"], brandPattern: /\bfetch\s+mcp\b|mcp[- ]server[- ]fetch/i, directPattern: /\bfetch\s+mcp\b|mcp[- ]server[- ]fetch/i },
  { presets: ["stripe"], brandPattern: /\bstripe\b/i },
  { presets: ["paypal"], brandPattern: /\bpaypal\b/i },
  { presets: ["posthog"], brandPattern: /\bposthog\b/i },
  { presets: ["huggingface"], brandPattern: /hugging\s*face/i },
  { presets: ["sequential-thinking"], brandPattern: /sequential[\s-]*thinking/i, directPattern: /sequential[\s-]*thinking/i },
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
