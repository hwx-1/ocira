import { DEFAULT_GENERAL_EXPERT_ID, type McpBlocker } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { expertRegistry } from "../experts/loader.js";
import { pluginRuntime } from "../plugin-runtime/manager.js";
import { evaluateDomainPolicy } from "../sandbox/network-proxy.js";
import { engineSettings } from "../system/settings.js";
import { listBotMcpBindings, listRunnableBotMcpServers, listRunnableUserMcpServers } from "../system/bot-mcp.js";
import type { McpApprovalHandler } from "../mcp/types.js";

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1";
}

export function mcpBlocker(): McpBlocker | undefined {
  const { sandbox } = engineSettings.get();
  if (sandbox.mode === "read-only") return "read-only";
  const network = sandbox.networkMode ?? (sandbox.allowNetwork ? "full" : "off");
  if (network !== "full" && sandbox.mode !== "full-access") return "offline";
}

/**
 * Granular server-aware MCP sandbox/network policy check:
 * - In `read-only` mode: permits read-only MCP invocations when `options.readOnlyOnly === true`.
 * - In `restricted` network mode: permits stdio MCPs, localhost HTTP MCPs (e.g. Figma Desktop),
 *   and remote HTTP MCPs whose hostname matches `allowedDomains` (and not `blockedDomains`).
 * - In `off` network mode (non-full-access): blocks network MCPs.
 */
export function mcpBlockerForServer(
  server?: { transport?: "stdio" | "http"; url?: string | null },
  options?: { readOnlyOnly?: boolean }
): McpBlocker | undefined {
  const { sandbox } = engineSettings.get();
  if (sandbox.mode === "read-only" && !options?.readOnlyOnly) return "read-only";
  if (sandbox.mode === "full-access") return undefined;

  const network = sandbox.networkMode ?? (sandbox.allowNetwork ? "full" : "off");
  if (network === "full") return undefined;
  if (network === "off") return "offline";

  // network === "restricted"
  if (!server) return undefined;
  if (server.transport === "stdio") return undefined;
  if (server.url) {
    try {
      const u = new URL(server.url);
      if (isLoopbackHost(u.hostname)) return undefined;
      const verdict = evaluateDomainPolicy(
        u.hostname,
        sandbox.allowedDomains ?? [],
        sandbox.blockedDomains ?? []
      );
      return verdict.allowed ? undefined : "offline";
    } catch {
      return "offline";
    }
  }
  return "offline";
}

export function mcpAccess(ids: (string | null | undefined)[]) {
  const roles = ids.filter((id): id is string => !!id && id !== DEFAULT_GENERAL_EXPERT_ID);
  const policy = expertRegistry.mcpPolicy(roles);
  const snapshot = JSON.stringify(policy);
  return { ...policy, current: () => JSON.stringify(expertRegistry.mcpPolicy(roles)) === snapshot };
}

export function mcpBlockerReason(block: McpBlocker | undefined): string {
  return block === "read-only" ? "当前沙箱为只读模式，无法连接 MCP；用户需在设置中允许写入。"
    : block === "offline" ? "当前网络策略禁止 MCP 连接；用户需在设置中放行网络或添加域名白名单。"
    : "当前沙箱或本轮操作限制不允许调用 MCP。";
}

/** Only live trusted registrations in the stable project are discoverable.
 * Re-read the record even after discovery, including on approval completion. */
export function mcpSources(botId: string | undefined, projectPath: string | undefined, live: () => boolean) {
  const servers = () => {
    if (!live()) return [];
    const userServers = listRunnableUserMcpServers();
    if (!botId) return userServers;
    const bot = daemonDb.getBot(botId);
    if (!bot?.enabled) return [];
    const botServers = listRunnableBotMcpServers(bot);
    if (!userServers.length) return botServers;
    // Bot-specific configurations override global user MCP servers of the same name.
    // Per-Bot bindings can selectively mute a global connector or bind a specific vault account.
    const seen = new Set(botServers.map(item => item.name.toLowerCase()));
    const bindings = new Map(listBotMcpBindings(bot).map(b => [b.serverId, b]));
    const boundGlobal = userServers.flatMap(item => {
      if (seen.has(item.name.toLowerCase())) return [];
      const binding = bindings.get(item.id);
      if (binding?.enabled === false) return [];
      return binding?.accountId ? [{ ...item, activeAccountId: binding.accountId }] : [item];
    });
    return [...botServers, ...boundGlobal];
  };
  const tools = () => live() ? pluginRuntime.registeredMcpTools(projectPath) : [];
  return { servers, shared: { manager: pluginRuntime.mcp, tools } };
}

export function mcpReview(request: Parameters<McpApprovalHandler>[0]) {
  const command = request.startProcess ? JSON.stringify(request.startProcess) : request.endpoint;
  const summary = request.startProcess ? "启动本机 MCP 进程 " + request.serverName
    : request.endpoint ? "连接 HTTP MCP 服务 " + request.serverName
    : "调用 MCP 工具 " + request.serverName + "/" + request.toolName;
  return { command, summary };
}
