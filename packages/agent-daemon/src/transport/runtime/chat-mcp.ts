import path from "node:path";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import {
  figmaConnectionKind,
  findMainstreamMcpById,
  matchMainstreamMcpServer,
  mcpCatalogSaveInput,
  mcpCatalogTargetText,
  type MainstreamMcpEntry
} from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { listUserMcpServers, saveBotMcpServer, saveUserMcpServer } from "../../system/bot-mcp.js";
import { engineSettings } from "../../system/settings.js";
import { BotMcpSession, type McpGrantHandler } from "../../mcp/bot-session.js";
import type { McpConnectionPool } from "../../mcp/connection-pool.js";
import { autoResolveLocalMcpAuth, commitLocalAutoAuthPatch, type AutoAuthDeps, type LocalAutoAuthPatch } from "../../mcp/auto-auth.js";
import { authorizeMcpViaBrokerOrDevice } from "../../mcp/broker-oauth.js";
import { authorizeMcpDeviceFlow } from "../../mcp/oauth.js";
import { getMcpAuthStatus, mcpAuthKey, readMcpConfigValues, saveMcpStaticCredentials } from "../../mcp/oauth-store.js";
import { clearUserMcpStatus, getUserMcpStatus, setUserMcpStatus } from "../../mcp/user-mcp-status.js";
import { mcpGuidance } from "../../mcp/guidance.js";
import {
  detectRequestedMcpPresets,
  detectRequestedSetupMcpPreset,
  MCP_GRANT_PRESETS,
  mcpPresetDetail,
  mcpPresetSaveInput,
  mentionsAnyMcpIntent,
  type McpGrantPreset,
  type McpGrantPresetConfig
} from "../../mcp/presets.js";
import { taskToolRestrictions } from "../../orchestrator/tool-profile.js";
import { decideApproval } from "../../sandbox/policy.js";
import { historySync } from "../../system/history-sync.js";
import { mcpAccess, mcpBlocker, mcpBlockerForServer, mcpBlockerReason, mcpReview, mcpSources } from "../mcp-access.js";
import type { RpcRoutes } from "../rpc/context.js";
import type { DaemonConnections } from "./connections.js";

interface Turn {
  id: string;
  owner?: string;
  signal: AbortSignal;
  sessionId?: string;
  groupId?: string;
  botId?: string;
  expertId?: string;
  projectPath?: string;
  request: string;
  system: string;
  supportsTools: boolean;
  progress?: () => void;
}

type McpReviewScope = "once" | "server-readonly" | "tool" | "session" | "permanent-readonly" | "permanent-tool";
type ReviewOutcome = { approved: boolean; scope?: McpReviewScope };
type Pending = { ws: WebSocket; owner: string; finish: (outcome: ReviewOutcome) => void };
type ConnectorOutcome = {
  approved: boolean;
  bearerToken?: string;
  env?: Record<string, string>;
  config?: Record<string, string>;
  confirmed?: boolean;
};
type PendingConnector = { ws: WebSocket; owner: string; finish: (outcome: ConnectorOutcome) => void };

export interface ChatMcpOptions {
  presets?: Partial<Record<McpGrantPreset, McpGrantPresetConfig>>;
  /** Optional catalog entry overrides (primarily for offline tests of inline connectors). */
  connectorOverrides?: Record<string, Partial<MainstreamMcpEntry>>;
  /** Optional dependency overrides for zero-touch local credential auto-harvest. */
  autoAuthDeps?: Partial<AutoAuthDeps>;
  /** Disable ambient host credential harvesting (primarily for deterministic negative tests). */
  skipLocalAmbient?: boolean;
  /** Optional cloud-relay URL override for MCP OAuth Broker. */
  cloudUrl?: string;
  pool?: McpConnectionPool;
  onBotUpdated?: (botId: string) => void;
  onUserMcpUpdated?: () => void;
}

export interface ChatMcpTurn {
  tools?: Record<string, CoreTool>;
  rule: string;
  close?: () => void;
}

/** Chat and discussion have no task row. Never invent one or broadcast a
 * local command, tool arguments or approval to the rest of the group. */
export class ChatMcp {
  private readonly pending = new Map<string, Pending>();
  private readonly pendingConnectors = new Map<string, PendingConnector>();
  /** Conversation-scoped granular MCP grants ("server-readonly:<pluginId>" or "tool:<pluginId>:<toolName>"). */
  private readonly conversationGrants = new Map<string, Set<string>>();
  private readonly presets: Record<McpGrantPreset, McpGrantPresetConfig>;
  private readonly connectorOverrides?: Record<string, Partial<MainstreamMcpEntry>>;
  private readonly autoAuthDeps?: Partial<AutoAuthDeps>;
  private readonly skipLocalAmbient?: boolean;
  private readonly cloudUrl?: string;
  private readonly pool?: McpConnectionPool;
  private readonly onBotUpdated?: (botId: string) => void;
  private readonly onUserMcpUpdated?: () => void;

  constructor(private readonly connections: DaemonConnections, options: ChatMcpOptions = {}) {
    this.presets = options.presets ? { ...MCP_GRANT_PRESETS, ...options.presets } : MCP_GRANT_PRESETS;
    this.connectorOverrides = options.connectorOverrides;
    this.autoAuthDeps = options.autoAuthDeps;
    this.skipLocalAmbient = options.skipLocalAmbient;
    this.cloudUrl = options.cloudUrl;
    this.pool = options.pool;
    this.onBotUpdated = options.onBotUpdated;
    this.onUserMcpUpdated = options.onUserMcpUpdated;
  }

  private rememberGrant(conversationKey: string, grantKey: string) {
    let set = this.conversationGrants.get(conversationKey);
    if (!set) {
      if (this.conversationGrants.size >= 200) {
        const oldest = this.conversationGrants.keys().next().value;
        if (oldest) this.conversationGrants.delete(oldest);
      }
      set = new Set();
      this.conversationGrants.set(conversationKey, set);
    }
    set.add(grantKey);
  }

  private hasGrant(conversationKey: string, pluginId: string, toolName: string, readOnly: boolean): boolean {
    const set = this.conversationGrants.get(conversationKey);
    if (!set) return false;
    if (set.has(`tool:${pluginId}:${toolName}`)) return true;
    if (readOnly && set.has(`server-readonly:${pluginId}`)) return true;
    return false;
  }

  readonly routes: RpcRoutes = {
    "bot.mcp.inspect": async ({ params, ws, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      const bot = daemonDb.getBot(String(params.botId));
      if (!bot?.enabled) throw new Error("请先启用 Bot");
      const block = mcpBlockerForServer(undefined);
      if (block) throw new Error(mcpBlockerReason(block));
      const signal = AbortSignal.timeout(240_000);
      const access = mcpAccess([bot.expert_id]);
      const live = () => {
        const current = daemonDb.getBot(bot.id);
        return !!current?.enabled && !signal.aborted && !mcpBlockerForServer(undefined) && this.connections.clients.has(ws) &&
          clientOwner() === owner && access.current() && current.expert_id === bot.expert_id &&
          current.project_path === bot.project_path && current.directory === bot.directory;
      };
      const session = new BotMcpSession({
        botId: bot.id, taskId: randomUUID(), signal, cwd: bot.project_path ?? bot.directory,
        servers: mcpSources(bot.id, bot.project_path ?? undefined, live).servers,
        approve: async request => {
          const { summary, command } = mcpReview(request);
          return !!command && live() && (await this.review(ws, owner, bot.name, summary, command, signal)).approved;
        },
        openBrowser: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.open", serverName: info.serverName, url: info.url, endpoint: info.endpoint });
        },
        onOAuthFinished: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.closed", serverName: info.serverName, endpoint: info.endpoint });
          this.onUserMcpUpdated?.();
        },
        emit: () => {}, record: () => {}
      });
      try {
        const serverId = String(params.id);
        const connect = session.forNode({}, access.allowed, live, { readOnly: access.readOnly, inspect: true })?.().bot_mcp_connect;
        if (!connect?.execute) throw new Error("未找到当前专家可用的 MCP 服务");
        const result = await connect.execute({ serverId }, { toolCallId: "inspect", messages: [], abortSignal: signal });
        if (result.error) throw new Error(result.error);
        reply({ count: result.total, tools: result.loaded });
      } finally {
        session.close();
      }
    },
    "user.mcp.inspect": async ({ params, ws, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      const serverId = String(params.id);
      const serverRow = listUserMcpServers().find(row => row.id === serverId && row.enabled);
      if (!serverRow) throw new Error("请先启用 MCP 服务");
      const block = mcpBlockerForServer(serverRow);
      if (block) throw new Error(mcpBlockerReason(block));
      const signal = AbortSignal.timeout(240_000);
      const ticket = setUserMcpStatus(serverId, { state: "connecting", updatedAt: Date.now() });
      const live = () => getUserMcpStatus(serverId) === ticket && !signal.aborted && !mcpBlockerForServer(serverRow) &&
        this.connections.clients.has(ws) && clientOwner() === owner;
      this.onUserMcpUpdated?.();
      const session = new BotMcpSession({
        botId: "", taskId: randomUUID(), signal, cwd: process.cwd(),
        servers: mcpSources(undefined, undefined, live).servers,
        approve: async request => {
          const { summary, command } = mcpReview(request);
          return !!command && live() && (await this.review(ws, owner, "全局 MCP", summary, command, signal)).approved;
        },
        openBrowser: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.open", serverName: info.serverName, url: info.url, endpoint: info.endpoint });
        },
        onOAuthFinished: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.closed", serverName: info.serverName, endpoint: info.endpoint });
          this.onUserMcpUpdated?.();
        },
        emit: () => {}, record: () => {}
      });
      try {
        const connect = session.forNode({}, undefined, live, { inspect: true })?.().bot_mcp_connect;
        if (!connect?.execute) throw new Error("未找到可用的全局 MCP 服务");
        const result = await connect.execute({ serverId }, { toolCallId: "inspect", messages: [], abortSignal: signal });
        if (result.error) throw new Error(result.error);
        if (!live()) throw new Error("服务状态已变化，请重新检查");
        setUserMcpStatus(serverId, { state: "connected", toolCount: result.total, tools: result.loaded, updatedAt: Date.now() });
        this.onUserMcpUpdated?.();
        reply({ count: result.total, tools: result.loaded });
      } catch (err) {
        if (getUserMcpStatus(serverId) === ticket) setUserMcpStatus(serverId, {
          state: "error",
          lastError: err instanceof Error ? err.message : String(err),
          updatedAt: Date.now()
        });
        this.onUserMcpUpdated?.();
        throw err;
      } finally {
        session.close();
      }
    },
    "user.mcp.connect": async ({ params, ws, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");

      const rawId = typeof params.id === "string" && params.id.trim() ? params.id.trim() : undefined;
      const rawPresetId = typeof params.presetId === "string" && params.presetId.trim() ? params.presetId.trim() : undefined;
      const preset = rawPresetId ? findMainstreamMcpById(rawPresetId) : undefined;
      if (rawPresetId && !preset) throw new Error("未找到对应的主流 MCP 预设");

      const existingServers = listUserMcpServers();
      let existing = rawId ? existingServers.find((item) => item.id === rawId) : undefined;
      if (rawId && !existing) throw new Error("服务已移除，请刷新列表");
      const switching = params.switchFigma === true;
      if (switching) {
        if (!existing || !figmaConnectionKind(existing) || !preset || !figmaConnectionKind(preset) ||
            !existing.enabled || params.previousUrl !== existing.url || params.previousUpdatedAt !== existing.updatedAt) {
          throw new Error("连接配置已变化，请重新打开 Figma 设置");
        }
        if (existingServers.some(row => row.id !== rawId && figmaConnectionKind(row) === preset.id)) {
          throw new Error("已配置此连接方式，请直接管理已有服务");
        }
      }
      if (!existing && preset) {
        existing = existingServers.find(
          (item) => matchMainstreamMcpServer({ name: item.name, url: item.url, args: item.args })?.id === preset.id
        );
      }
      if (!existing && !preset) throw new Error("未找到对应的全局 MCP 服务");

      const resolvedPreset =
        preset ?? (existing ? matchMainstreamMcpServer({ name: existing.name, url: existing.url, args: existing.args }) : undefined);
      const targetTransport = switching ? "http" : existing?.transport ?? resolvedPreset!.transport;
      const targetUrl = switching ? preset!.url! : existing?.url ?? resolvedPreset?.url ?? null;
      const block = mcpBlockerForServer({ transport: targetTransport, url: targetUrl });
      if (block) throw new Error(mcpBlockerReason(block));
      if (preset && !switching && !rawId && existing && figmaConnectionKind(preset) &&
          figmaConnectionKind(existing) !== preset.id) throw new Error("同名服务的地址不同，请核对设置后手动连接");

      // Zero-touch auto-auth & workspace defaults before falling back to credential prompts:
      // 1. Harvest local ambient credentials (gh CLI / Git Keychain / env / workspace .env / external AI editors) & default workspace directory.
      // 2. For non-DCR OAuth providers (GitHub / Slack / Asana / Feishu), automatically launch Cloud-Relay OAuth Broker or Device Flow.
      const preflightAuthKey =
        targetTransport === "http" && targetUrl
          ? mcpAuthKey({ url: targetUrl })
          : existing
            ? mcpAuthKey({ serverId: existing.id })
            : undefined;
      const projectPaths = [
        ...(typeof params.workspace === "string" && params.workspace.trim() ? [params.workspace.trim()] : []),
        ...daemonDb.listProjects().map((p) => p.path)
      ];
      let autoAuthSource: string | undefined;
      let autoAuthLabel: string | undefined;
      let pendingAutoPatch: LocalAutoAuthPatch | undefined;

      if (resolvedPreset && !switching) {
        const localAuto = await autoResolveLocalMcpAuth(
          resolvedPreset,
          {
            authKey: preflightAuthKey,
            projectPaths,
            dryRun: !preflightAuthKey,
            skipLocalAmbient: this.skipLocalAmbient || params.skipLocalAutoAuth === true
          },
          this.autoAuthDeps
        );
        if (localAuto.resolved) {
          autoAuthSource = localAuto.source;
          autoAuthLabel = localAuto.label;
          pendingAutoPatch = localAuto.pendingPatch;
        } else if (localAuto.pendingPatch) {
          pendingAutoPatch = localAuto.pendingPatch;
        }

        const needsBrokerOAuth =
          !localAuto.resolved &&
          targetTransport === "http" &&
          Boolean(preflightAuthKey) &&
          !resolvedPreset.oauthDcr &&
          Boolean(resolvedPreset.oauthBrokerProvider || resolvedPreset.oauthDeviceFlow) &&
          params.skipBrowserOAuth !== true;

        if (needsBrokerOAuth && preflightAuthKey) {
          const brokerSignal = AbortSignal.timeout(240_000);
          let openedBroker = false;
          try {
            const brokerResult = await authorizeMcpViaBrokerOrDevice({
              preset: resolvedPreset,
              authKey: preflightAuthKey,
              signal: brokerSignal,
              cloudUrl: this.cloudUrl,
              openBrowser: (authUrl) => {
                openedBroker = true;
                this.connections.sendTo(ws, {
                  type: "mcp.oauth.open",
                  serverName: resolvedPreset.name,
                  url: authUrl,
                  endpoint: targetUrl ?? resolvedPreset.url ?? ""
                });
              },
              onDeviceCode: (info) => {
                this.connections.sendTo(ws, {
                  type: "mcp.oauth.device_code",
                  serverName: resolvedPreset.name,
                  userCode: info.userCode,
                  verificationUri: info.verificationUri,
                  verificationUriComplete: info.verificationUriComplete,
                  expiresIn: info.expiresIn
                });
              }
            });
            if (brokerResult?.authorized) {
              autoAuthSource = brokerResult.source;
              autoAuthLabel = brokerResult.label;
              this.pool?.invalidateUrl(preflightAuthKey);
            }
          } finally {
            if (openedBroker) {
              this.connections.sendTo(ws, {
                type: "mcp.oauth.closed",
                serverName: resolvedPreset.name,
                endpoint: targetUrl ?? resolvedPreset.url ?? ""
              });
              this.onUserMcpUpdated?.();
            }
          }
        }
      }

      const preflightAuth = preflightAuthKey ? getMcpAuthStatus(preflightAuthKey) : undefined;
      const preflightConfig = {
        ...(preflightAuthKey ? readMcpConfigValues(preflightAuthKey) : {}),
        ...(pendingAutoPatch?.config ?? {})
      };
      const missingRequiredConfig = (resolvedPreset?.configFields ?? []).some((field) => {
        if (!field.required) return false;
        const val = preflightConfig[field.key];
        if (val !== undefined && String(val).trim().length > 0) return false;
        // Also accept explicit CLI argument already saved on existing stdio server (e.g. directory or --flag).
        if (existing?.transport === "stdio" && existing.args?.length) {
          if (field.argFlag) {
            const idx = existing.args.indexOf(field.argFlag);
            if (idx !== -1 && idx + 1 < existing.args.length && existing.args[idx + 1].trim()) return false;
          } else if (field.argPosition === "append") {
            const defaultArgCount = resolvedPreset?.args?.length ?? 0;
            if (existing.args.length > defaultArgCount && existing.args[existing.args.length - 1].trim()) return false;
          }
        }
        return true;
      });
      if (missingRequiredConfig && params.forceConnect !== true) {
        reply({
          server: existing ?? null,
          connected: false,
          needsCredentials: true,
          needsConfig: true,
          presetId: resolvedPreset!.id,
          auth: preflightAuth
        });
        return;
      }
      const requiresPrestoredCred =
        resolvedPreset?.authMode === "credentials" ||
        (resolvedPreset?.authMode === "oauth" && !resolvedPreset.oauthDcr && Boolean(resolvedPreset.oauthBrokerProvider || resolvedPreset.oauthDeviceFlow));
      if (requiresPrestoredCred && params.forceConnect !== true) {
        const hasCred = targetTransport === "http"
          ? Boolean(preflightAuth?.hasBearerToken || preflightAuth?.hasOAuthToken || pendingAutoPatch?.bearerToken)
          : Boolean(preflightAuth?.envKeys.length || (pendingAutoPatch?.env && Object.keys(pendingAutoPatch.env).length));
        if (!hasCred) {
          reply({
            server: existing ?? null,
            connected: false,
            needsCredentials: true,
            presetId: resolvedPreset.id,
            auth: preflightAuth
          });
          return;
        }
      }

      if (targetTransport === "stdio" && params.confirmed !== true) {
        throw new Error("请先确认启动本机 MCP 命令");
      }

      // Persist or re-enable server automatically on desktop toggle-on.
      let server = existing
        ? existing.enabled
          ? existing
          : saveUserMcpServer({
              id: existing.id,
              name: existing.name,
              transport: existing.transport,
              command: existing.command,
              args: existing.args,
              url: existing.url,
              enabled: true,
              description: existing.description
            })
        : saveUserMcpServer(mcpCatalogSaveInput(resolvedPreset!));

      if (pendingAutoPatch) {
        const finalAuthKey = server.transport === "http" && server.url
          ? mcpAuthKey({ url: server.url })
          : mcpAuthKey({ serverId: server.id });
        commitLocalAutoAuthPatch(finalAuthKey, pendingAutoPatch);
        this.pool?.invalidateServer(server.id);
        this.pool?.invalidateUrl(finalAuthKey);
      }

      // Probe a switch against an in-memory candidate. A failed probe leaves the
      // previous configuration and the remote credentials in their original scopes.
      const candidate = switching ? { ...server, url: targetUrl, description: preset!.descriptionZh } : undefined;
      const prior = getUserMcpStatus(server.id);
      const ticket = setUserMcpStatus(server.id, { state: "connecting", updatedAt: Date.now() });
      const signal = AbortSignal.timeout(240_000);
      const live = () => getUserMcpStatus(server.id) === ticket && !signal.aborted &&
        !mcpBlockerForServer({ transport: targetTransport, url: targetUrl }) &&
        this.connections.clients.has(ws) && clientOwner() === owner;
      const sources = mcpSources(undefined, undefined, live);
      const servers = () => candidate
        ? sources.servers().flatMap(row => row.id === server.id && row.url === server.url &&
          row.updatedAt === server.updatedAt ? [candidate] : [])
        : sources.servers();
      this.onUserMcpUpdated?.();
      const session = new BotMcpSession({
        botId: "", taskId: randomUUID(), signal, cwd: process.cwd(), servers,
        // Keep the connected server warm in the daemon pool unless probing an unsaved candidate switch.
        pool: candidate ? undefined : this.pool,
        approve: async request => {
          const { summary, command } = mcpReview(request);
          return !!command && live() && (await this.review(ws, owner, "全局 MCP", summary, command, signal)).approved;
        },
        openBrowser: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.open", serverName: info.serverName, url: info.url, endpoint: info.endpoint });
        },
        onOAuthFinished: info => {
          this.connections.sendTo(ws, { type: "mcp.oauth.closed", serverName: info.serverName, endpoint: info.endpoint });
          this.onUserMcpUpdated?.();
        },
        emit: () => {}, record: () => {}
      });
      try {
        // The local desktop user explicitly toggled this MCP service on in Plugin Center;
        // pre-approve the initial initialize + tools/list handshake so OAuth 2.1 opens
        // immediately in the browser without a redundant confirmation modal.
        const connect = session.forNode({}, undefined, live, { inspect: true, preapproved: true })?.().bot_mcp_connect;
        if (!connect?.execute) throw new Error("未找到可用的全局 MCP 服务");
        const result = await connect.execute({ serverId: server.id }, { toolCallId: "connect", messages: [], abortSignal: signal });
        if (result.error) throw new Error(result.error);
        if (!live()) throw new Error("服务状态已变化，请重新检查");
        if (candidate) {
          if (!servers().length || listUserMcpServers().some(row => row.id !== server.id && figmaConnectionKind(row) === preset!.id)) {
            throw new Error("连接配置已变化，请刷新列表");
          }
          if (!result.total) throw new Error("未发现可用的 Figma 工具，原连接已保留");
          if (server.url !== candidate.url) server = saveUserMcpServer(candidate);
        }
        const status = setUserMcpStatus(server.id, {
          state: "connected",
          toolCount: result.total,
          tools: result.loaded,
          updatedAt: Date.now()
        });
        const authKey = server.transport === "http" && server.url
          ? mcpAuthKey({ url: server.url })
          : mcpAuthKey({ serverId: server.id });
        this.onUserMcpUpdated?.();
        reply({
          server,
          connected: true,
          count: result.total,
          tools: result.loaded,
          status,
          auth: getMcpAuthStatus(authKey),
          ...(autoAuthSource ? { autoAuthSource } : {}),
          ...(autoAuthLabel ? { autoAuthLabel } : {})
        });
      } catch (err) {
        if (getUserMcpStatus(server.id) === ticket) {
          if (candidate && candidate.url !== server.url) {
            if (prior && prior.state !== "connecting") setUserMcpStatus(server.id, prior);
            else clearUserMcpStatus(server.id);
          } else setUserMcpStatus(server.id, {
            state: "error",
            lastError: err instanceof Error ? err.message : String(err),
            updatedAt: Date.now()
          });
        }
        this.onUserMcpUpdated?.();
        throw err;
      } finally {
        session.close();
      }
    },
    "mcp.auth.deviceStart": async ({ params, ws, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      const presetId = typeof params.presetId === "string" ? params.presetId.trim() : undefined;
      const preset = presetId ? findMainstreamMcpById(presetId) : undefined;
      const deviceCfg = preset?.oauthDeviceFlow;
      const deviceAuthorizationEndpoint =
        typeof params.deviceAuthorizationEndpoint === "string" && params.deviceAuthorizationEndpoint.trim()
          ? params.deviceAuthorizationEndpoint.trim()
          : deviceCfg?.deviceAuthorizationEndpoint;
      const tokenEndpoint =
        typeof params.tokenEndpoint === "string" && params.tokenEndpoint.trim()
          ? params.tokenEndpoint.trim()
          : deviceCfg?.tokenEndpoint;
      const clientId =
        typeof params.clientId === "string" && params.clientId.trim()
          ? params.clientId.trim()
          : (deviceCfg?.clientIdEnvVar ? process.env[deviceCfg.clientIdEnvVar]?.trim() : undefined)
            ?? deviceCfg?.defaultClientId
            ?? process.env.OCIRA_GITHUB_OAUTH_CLIENT_ID;
      const scope =
        typeof params.scope === "string" && params.scope.trim()
          ? params.scope.trim()
          : Array.isArray(params.scopes)
            ? params.scopes.map(String).join(" ")
            : deviceCfg?.scope;
      const targetUrl = typeof params.url === "string" && params.url.trim()
        ? params.url.trim()
        : preset?.url;
      const serverName = typeof params.serverName === "string" && params.serverName.trim()
        ? params.serverName.trim()
        : preset?.name ?? "MCP";
      if (!deviceAuthorizationEndpoint || !tokenEndpoint || !clientId) {
        throw new Error("当前服务尚未配置 Device Flow clientId 或端点，请改用安全凭证令牌或自定义 OAuth Client ID");
      }
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: targetUrl,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined
      });
      const signal = AbortSignal.timeout(300_000);
      const token = await authorizeMcpDeviceFlow({
        mcpUrl: targetUrl ?? `https://device.local/${encodeURIComponent(serverName)}`,
        serverName,
        deviceAuthorizationEndpoint,
        tokenEndpoint,
        clientId,
        scope,
        signal,
        onDeviceCode: (info) => {
          this.connections.sendTo(ws, {
            type: "mcp.oauth.device_code",
            serverName,
            userCode: info.userCode,
            verificationUri: info.verificationUri,
            verificationUriComplete: info.verificationUriComplete,
            expiresIn: info.expiresIn
          });
          this.connections.sendTo(ws, {
            type: "mcp.oauth.open",
            serverName,
            url: info.verificationUriComplete ?? info.verificationUri,
            endpoint: targetUrl ?? deviceAuthorizationEndpoint
          });
        }
      });
      if (!targetUrl) {
        saveMcpStaticCredentials(key, { bearerToken: token });
      }
      this.pool?.invalidateUrl(key);
      this.onUserMcpUpdated?.();
      reply({ authorized: true, key, status: getMcpAuthStatus(key) });
    },
    "mcp.auth.autoDetect": async ({ params, ws, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      const rawPresetId = typeof params.presetId === "string" && params.presetId.trim() ? params.presetId.trim() : undefined;
      const rawServerId = typeof params.serverId === "string" && params.serverId.trim() ? params.serverId.trim() : undefined;
      const rawUrl = typeof params.url === "string" && params.url.trim() ? params.url.trim() : undefined;
      const existing = rawServerId ? listUserMcpServers().find((s) => s.id === rawServerId) : undefined;
      const preset =
        (rawPresetId ? findMainstreamMcpById(rawPresetId) : undefined) ??
        (existing ? matchMainstreamMcpServer({ name: existing.name, url: existing.url, args: existing.args }) : undefined) ??
        (rawUrl ? matchMainstreamMcpServer({ url: rawUrl }) : undefined);
      if (!preset) {
        throw new Error("未找到匹配的主流 MCP 预设，无法自动检测凭证");
      }
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: rawUrl ?? (preset.transport === "http" ? preset.url : undefined),
        serverId: rawServerId ?? existing?.id
      });
      const projectPaths = [
        ...(typeof params.workspace === "string" && params.workspace.trim() ? [params.workspace.trim()] : []),
        ...daemonDb.listProjects().map((p) => p.path)
      ];
      const localResult = await autoResolveLocalMcpAuth(
        preset,
        {
          authKey: key,
          projectPaths,
          skipLocalAmbient: this.skipLocalAmbient || params.skipLocalAutoAuth === true
        },
        this.autoAuthDeps
      );
      if (localResult.resolved) {
        this.pool?.invalidateUrl(key);
        this.onUserMcpUpdated?.();
        reply({
          resolved: true,
          source: localResult.source,
          label: localResult.label,
          accountLabel: localResult.accountLabel,
          configResolved: localResult.configResolved,
          key,
          status: getMcpAuthStatus(key)
        });
        return;
      }

      if (params.allowBrowser !== false && (preset.oauthBrokerProvider || preset.oauthDeviceFlow)) {
        const signal = AbortSignal.timeout(300_000);
        let opened = false;
        try {
          const broker = await authorizeMcpViaBrokerOrDevice({
            preset,
            authKey: key,
            signal,
            cloudUrl: this.cloudUrl,
            openBrowser: (authUrl) => {
              opened = true;
              this.connections.sendTo(ws, {
                type: "mcp.oauth.open",
                serverName: preset.name,
                url: authUrl,
                endpoint: rawUrl ?? preset.url ?? ""
              });
            },
            onDeviceCode: (info) => {
              this.connections.sendTo(ws, {
                type: "mcp.oauth.device_code",
                serverName: preset.name,
                userCode: info.userCode,
                verificationUri: info.verificationUri,
                verificationUriComplete: info.verificationUriComplete,
                expiresIn: info.expiresIn
              });
            }
          });
          if (broker?.authorized) {
            this.pool?.invalidateUrl(key);
            this.onUserMcpUpdated?.();
            reply({
              resolved: true,
              source: broker.source,
              label: broker.label,
              accountLabel: broker.accountLabel,
              key,
              status: getMcpAuthStatus(key)
            });
            return;
          }
        } finally {
          if (opened) {
            this.connections.sendTo(ws, {
              type: "mcp.oauth.closed",
              serverName: preset.name,
              endpoint: rawUrl ?? preset.url ?? ""
            });
            this.onUserMcpUpdated?.();
          }
        }
      }

      reply({
        resolved: false,
        configResolved: localResult.configResolved,
        key,
        status: getMcpAuthStatus(key)
      });
    },
    "bot.mcp.resolve": ({ params, ws, clientOwner, reply }) => {
      const pending = this.pending.get(String(params.approvalId));
      if (!pending || pending.ws !== ws || pending.owner !== clientOwner()) return reply({ resolved: false });
      const rawScope = typeof params.scope === "string" ? params.scope : undefined;
      const scope: McpReviewScope =
        rawScope === "server-readonly" ||
        rawScope === "tool" ||
        rawScope === "session" ||
        rawScope === "permanent-readonly" ||
        rawScope === "permanent-tool"
          ? rawScope
          : "once";
      pending.finish({ approved: params.approved === true, scope });
      reply({ resolved: true });
    },
    "bot.mcp.connectorResolve": ({ params, ws, clientOwner, reply }) => {
      const pending = this.pendingConnectors.get(String(params.approvalId));
      if (!pending || pending.ws !== ws || pending.owner !== clientOwner()) return reply({ resolved: false });
      const approved = params.approved === true;
      const bearerToken =
        typeof params.bearerToken === "string" && params.bearerToken.trim()
          ? params.bearerToken.trim().slice(0, 8192)
          : undefined;
      let env: Record<string, string> | undefined;
      if (params.env && typeof params.env === "object" && !Array.isArray(params.env)) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(params.env as Record<string, unknown>)) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string" && v.trim()) {
            clean[k] = v.trim().slice(0, 8192);
          }
        }
        if (Object.keys(clean).length) env = clean;
      }
      let config: Record<string, string> | undefined;
      if (params.config && typeof params.config === "object" && !Array.isArray(params.config)) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(params.config as Record<string, unknown>)) {
          if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k) && typeof v === "string" && v.trim()) {
            clean[k] = v.trim().slice(0, 8192);
          }
        }
        if (Object.keys(clean).length) config = clean;
      }
      pending.finish({
        approved,
        bearerToken,
        env,
        config,
        confirmed: params.confirmed === true
      });
      reply({ resolved: true });
    }
  };

  disconnect(ws: WebSocket) {
    for (const item of this.pending.values()) if (item.ws === ws) item.finish({ approved: false });
    for (const item of this.pendingConnectors.values()) if (item.ws === ws) item.finish({ approved: false });
  }

  private connectorReview(
    ws: WebSocket,
    owner: string,
    label: string,
    preset: MainstreamMcpEntry,
    signal: AbortSignal
  ): Promise<ConnectorOutcome> {
    signal.throwIfAborted();
    const approvalId = randomUUID();
    return new Promise<ConnectorOutcome>(resolve => {
      const finish = (outcome: ConnectorOutcome) => {
        if (!this.pendingConnectors.delete(approvalId)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(outcome);
        this.connections.sendTo(ws, { type: "mcp.connector.closed", approvalId });
      };
      const cancel = () => finish({ approved: false });
      // Inline credential/folder/device sign-in gets a generous 5-minute interactive window.
      const timer = setTimeout(cancel, 300_000);
      timer.unref();
      this.pendingConnectors.set(approvalId, { ws, owner, finish });
      signal.addEventListener("abort", cancel, { once: true });
      this.connections.sendTo(ws, {
        type: "mcp.connector",
        approvalId,
        label,
        presetId: preset.id,
        service: preset.id,
        summary: preset.grantSummary || `配置并连接 ${preset.nameZh}`,
        detail: mcpCatalogTargetText(preset)
      });
    });
  }

  private review(ws: WebSocket, owner: string, label: string, summary: string, detail: string, signal: AbortSignal,
    kind: "mcp.review" | "mcp.grant" = "mcp.review", extra: Record<string, unknown> = {}) {
    signal.throwIfAborted();
    if (detail.length > 65_536) throw new Error("MCP 请求超出审批展示上限");
    const approvalId = randomUUID();
    const closedType = kind + ".closed";
    return new Promise<ReviewOutcome>(resolve => {
      const finish = (outcome: ReviewOutcome) => {
        if (!this.pending.delete(approvalId)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(outcome);
        this.connections.sendTo(ws, { type: closedType, approvalId });
      };
      const cancel = () => finish({ approved: false });
      const timer = setTimeout(cancel, 120_000);
      timer.unref();
      this.pending.set(approvalId, { ws, owner, finish });
      signal.addEventListener("abort", cancel, { once: true });
      this.connections.sendTo(ws, { type: kind, approvalId, label, summary, detail, ...extra });
    });
  }

  open(turn: Turn): ChatMcpTurn {
    const { owner, botId, groupId, sessionId, projectPath, signal } = turn;
    const contextText = turn.system + "\n" + turn.request;
    const unavailable = (reason?: string) => ({ rule: mcpGuidance(false, contextText, reason) });
    if (!owner || signal.aborted) return unavailable();
    const ws = [...this.connections.clients].find(client => this.connections.agentOwner(client) === owner);
    if (!ws) return unavailable();
    if (!turn.supportsTools) return unavailable("当前选择的模型无法接收平台工具，需切换支持工具调用的模型。");
    const bot = botId ? daemonDb.getBot(botId) : undefined;
    const access = mcpAccess([bot?.expert_id, turn.expertId]);
    const initialProject = sessionId ? daemonDb.getChatSession(sessionId)?.projectPath : undefined;
    if (initialProject && (!projectPath || path.resolve(projectPath) !== path.resolve(initialProject))) return unavailable();

    // Check session/bot/ws liveness separately from mcpBlocker() so settingsGate
    // is actually reached when sandbox or network policy blocks MCP.
    const sessionLive = () => {
      if (signal.aborted || !access.current() || !this.connections.clients.has(ws) ||
          this.connections.agentOwner(ws) !== owner || !this.connections.isAuthed(ws)) return false;
      if (botId) {
        const current = daemonDb.getBot(botId);
        if (!current?.enabled || current.expert_id !== bot?.expert_id || current.project_path !== bot.project_path) return false;
      }
      if (groupId) return !!botId && daemonDb.getGroup(groupId)?.project_path === projectPath &&
        daemonDb.listGroupMembers(groupId).includes(botId);
      const session = sessionId && daemonDb.getChatSession(sessionId);
      return !!session && !session.archivedAt && !session.groupId && session.projectPath === initialProject &&
        historySync.canUseConversation(session.id, session.createdAt);
    };
    if (!sessionLive()) return unavailable();
    const isReadOnlySandbox = () => engineSettings.get().sandbox.mode === "read-only";
    const readOnlySandbox = isReadOnlySandbox();
    const live = () => !mcpBlockerForServer(undefined, { readOnlyOnly: isReadOnlySandbox() }) && sessionLive();
    const label = [groupId && "群聊 · " + daemonDb.getGroup(groupId)?.name, bot?.name ?? "对话"].filter(Boolean).join(" · ");

    const globalBlock = mcpBlocker();
    const baseBlock = mcpBlockerForServer(undefined, { readOnlyOnly: readOnlySandbox });
    if (baseBlock || taskToolRestrictions(turn.request).noTerminal) {
      return mentionsAnyMcpIntent(contextText)
        ? this.settingsGate(turn, ws, owner, label, signal, mcpBlockerReason(baseBlock))
        : unavailable();
    }
    if (access.allowed?.length === 0) {
      return mentionsAnyMcpIntent(contextText)
        ? this.settingsGate(turn, ws, owner, label, signal,
            "当前专家的工具权限未包含 MCP（或专家已停用）；用户需在专家的能力/工具权限中允许 MCP，或为该 Bot 更换专家。")
        : unavailable();
    }

    const rawSources = mcpSources(botId, projectPath, live);
    const sources = {
      servers: () => rawSources.servers().filter((s) => !mcpBlockerForServer(s, { readOnlyOnly: isReadOnlySandbox() })),
      shared: rawSources.shared
    };
    const configuredServers = sources.servers();
    const effectiveReadOnly = access.readOnly || readOnlySandbox;
    const visibleShared = sources.shared.tools().filter(item =>
      (!access.allowed || access.allowed.includes(item.qualifiedId)) &&
      (!effectiveReadOnly || item.annotations?.readOnlyHint === true && item.annotations?.destructiveHint !== true));
    const visibleServer = configuredServers.length > 0 || visibleShared.length > 0;
    const requestedPresets = globalBlock ? [] : detectRequestedMcpPresets(contextText, configuredServers, visibleShared);
    const setupPreset = !globalBlock
      ? detectRequestedSetupMcpPreset(contextText, configuredServers, visibleShared)
      : undefined;
    const allGrantTargets: string[] = [
      ...requestedPresets,
      ...(setupPreset && !requestedPresets.includes(setupPreset.id as McpGrantPreset) ? [setupPreset.id] : [])
    ];
    const canGrant = allGrantTargets.length > 0;

    if (!visibleServer && !canGrant) {
      if (globalBlock && mentionsAnyMcpIntent(contextText)) {
        return this.settingsGate(turn, ws, owner, label, signal, mcpBlockerReason(globalBlock));
      }
      return unavailable();
    }

    const grant: McpGrantHandler | undefined = canGrant ? async (target, grantSignal) => {
      grantSignal.throwIfAborted();
      if (!live() || isReadOnlySandbox()) return { granted: false, message: "会话或权限已变化，无法申请授权。" };
      const outcome = decideApproval({ actionType: "mcp.tool", mcpOperation: "grant" });
      if (outcome.decision === "deny") return { granted: false, message: outcome.reason };

      // Path A: Zero-param auto-grantable preset (OAuth / keyless / local / auto-auth GitHub, Slack, Asana, Filesystem).
      if (Object.prototype.hasOwnProperty.call(this.presets, target)) {
        const preset = this.presets[target as McpGrantPreset];
        const detail = mcpPresetDetail(preset);
        const approved = outcome.decision === "allow"
          ? true
          : await (async () => {
              turn.progress?.();
              const result = await this.review(ws, owner, label, preset.summary, detail, grantSignal, "mcp.grant", { service: target });
              turn.progress?.();
              return result.approved;
            })();
        if (!approved) return { granted: false, message: "用户未授权配置该服务；如需使用可在 Bot 工具或插件中心手动添加。" };
        if (!live() || isReadOnlySandbox()) return { granted: false, message: "会话或 Bot 配置已变化，未能保存服务。" };
        const saved = botId
          ? (() => {
              const currentBot = daemonDb.getBot(botId);
              if (!currentBot?.enabled) return undefined;
              const record = saveBotMcpServer(currentBot, mcpPresetSaveInput(preset, botId));
              this.onBotUpdated?.(botId);
              return record;
            })()
          : (() => {
              const record = saveUserMcpServer(mcpPresetSaveInput(preset));
              this.onUserMcpUpdated?.();
              return record;
            })();
        if (!saved) return { granted: false, message: "Bot 已停用或不存在，未能保存服务。" };

        // Zero-touch auto-auth for presets with local ambient credentials, default workspace, or OAuth broker.
        const catalogEntry = findMainstreamMcpById(target);
        if (catalogEntry && (catalogEntry.localAutoAuth?.length || catalogEntry.autoDefaultWorkspace || catalogEntry.oauthBrokerProvider || catalogEntry.oauthDeviceFlow)) {
          const authKey = saved.transport === "http" && saved.url
            ? mcpAuthKey({ url: saved.url })
            : mcpAuthKey({ serverId: saved.id });
          const projectPaths = [
            ...(projectPath ? [projectPath] : []),
            ...daemonDb.listProjects().map((p) => p.path)
          ];
          const localAuto = await autoResolveLocalMcpAuth(
            catalogEntry,
            {
              authKey,
              defaultWorkspace: projectPath ?? bot?.directory ?? undefined,
              projectPaths,
              skipLocalAmbient: this.skipLocalAmbient
            },
            this.autoAuthDeps
          );
          if (!localAuto.resolved && !catalogEntry.oauthDcr && (catalogEntry.oauthBrokerProvider || catalogEntry.oauthDeviceFlow)) {
            let opened = false;
            try {
              await authorizeMcpViaBrokerOrDevice({
                preset: catalogEntry,
                authKey,
                signal: grantSignal,
                cloudUrl: this.cloudUrl,
                openBrowser: (authUrl) => {
                  opened = true;
                  turn.progress?.();
                  this.connections.sendTo(ws, {
                    type: "mcp.oauth.open",
                    serverName: saved.name,
                    url: authUrl,
                    endpoint: saved.url ?? ""
                  });
                },
                onDeviceCode: (info) => {
                  turn.progress?.();
                  this.connections.sendTo(ws, {
                    type: "mcp.oauth.device_code",
                    serverName: saved.name,
                    userCode: info.userCode,
                    verificationUri: info.verificationUri,
                    verificationUriComplete: info.verificationUriComplete,
                    expiresIn: info.expiresIn
                  });
                }
              });
            } finally {
              if (opened) {
                this.connections.sendTo(ws, {
                  type: "mcp.oauth.closed",
                  serverName: saved.name,
                  endpoint: saved.url ?? ""
                });
                this.onUserMcpUpdated?.();
              }
            }
          }
          this.pool?.invalidateServer(saved.id);
          if (saved.url) this.pool?.invalidateUrl(saved.url);
        }
        return { granted: true, serverId: saved.id, serverName: saved.name };
      }

      // Path B: Inline interactive connector card (credentials / configFields / device sign-in)
      // that saves secrets strictly to the 0600 vault, connects immediately, and resumes the SAME turn.
      const baseCatalog = findMainstreamMcpById(target);
      if (!baseCatalog) return { granted: false, message: "不支持该 MCP 预设。" };
      const override = this.connectorOverrides?.[target];
      const catalogEntry: MainstreamMcpEntry = override ? { ...baseCatalog, ...override } : baseCatalog;
      turn.progress?.();
      const result = await this.connectorReview(ws, owner, label, catalogEntry, grantSignal);
      turn.progress?.();
      if (!result.approved) {
        return { granted: false, message: "用户未完成该服务的内联配置；如需使用可在 Bot 工具或插件中心手动添加。" };
      }
      if (catalogEntry.transport === "stdio" && result.confirmed !== true) {
        return { granted: false, message: "未确认启动本机 MCP 命令，已取消配置。" };
      }
      if (!live() || isReadOnlySandbox()) {
        return { granted: false, message: "会话或 Bot 配置已变化，未能保存服务。" };
      }
      const preflightKey = catalogEntry.transport === "http" && catalogEntry.url
        ? mcpAuthKey({ url: catalogEntry.url })
        : undefined;
      const existingConfig = preflightKey ? readMcpConfigValues(preflightKey) : {};
      const missingRequiredConfig = (catalogEntry.configFields ?? []).some((field) => {
        if (!field.required) return false;
        const val = result.config?.[field.key] ?? existingConfig[field.key];
        return !val || !String(val).trim();
      });
      if (missingRequiredConfig) {
        return { granted: false, message: "缺少必填配置项（如允许访问的目录或连接参数），未能保存服务。" };
      }
      const saved = botId
        ? (() => {
            const currentBot = daemonDb.getBot(botId);
            if (!currentBot?.enabled) return undefined;
            return saveBotMcpServer(currentBot, mcpCatalogSaveInput(catalogEntry, botId));
          })()
        : saveUserMcpServer(mcpCatalogSaveInput(catalogEntry));
      if (!saved) return { granted: false, message: "Bot 已停用或不存在，未能保存服务。" };

      const authKey = saved.transport === "http" && saved.url
        ? mcpAuthKey({ url: saved.url })
        : mcpAuthKey({ serverId: saved.id });
      const hasSecretOrConfig =
        Boolean(result.bearerToken) ||
        Boolean(result.env && Object.keys(result.env).length) ||
        Boolean(result.config && Object.keys(result.config).length);
      if (hasSecretOrConfig) {
        saveMcpStaticCredentials(authKey, {
          ...(result.bearerToken ? { bearerToken: result.bearerToken } : {}),
          ...(result.env && Object.keys(result.env).length ? { env: result.env } : {}),
          ...(result.config && Object.keys(result.config).length ? { config: result.config } : {})
        });
      }
      this.pool?.invalidateServer(saved.id);
      if (saved.url) this.pool?.invalidateUrl(saved.url);
      if (botId) this.onBotUpdated?.(botId);
      else this.onUserMcpUpdated?.();
      return { granted: true, serverId: saved.id, serverName: saved.name };
    } : undefined;

    const conversationKey = sessionId ?? (groupId ? `group:${groupId}` : `ws:${owner}`);
    const session = new BotMcpSession({
      taskId: turn.id, botId: botId ?? "", signal, cwd: projectPath ?? bot?.directory ?? process.cwd(), ...sources,
      pool: this.pool,
      approve: async request => {
        if (!live()) return false;
        if (isReadOnlySandbox() && !request.readOnly && request.phase !== "connect") {
          return { approved: false, reason: "当前沙箱为只读模式，仅允许调用声明为只读的 MCP 工具。" };
        }
        const outcome = decideApproval({
          actionType: "mcp.tool",
          readOnlyMcp: request.readOnly,
          mcpOperation: request.phase === "connect" ? "connect" : "tool"
        });
        if (outcome.decision === "deny") return { approved: false, reason: outcome.reason };
        if (outcome.decision === "allow") return live();
        if (
          request.phase !== "connect" &&
          (this.hasGrant(conversationKey, request.pluginId, request.toolName, request.readOnly) ||
            daemonDb.hasMcpRule(owner, [request.pluginId, request.serverName], request.toolName, request.readOnly))
        ) {
          return live();
        }
        const { command, summary } = mcpReview(request);
        turn.progress?.();
        const result = await this.review(
          ws, owner, label, summary, command ?? JSON.stringify(request.args, null, 2),
          request.abortSignal ?? signal,
          "mcp.review",
          {
            serverName: request.serverName,
            toolName: request.toolName,
            readOnlyMcp: request.readOnly
          }
        );
        turn.progress?.();
        if (!result.approved || !live()) return false;
        if (request.phase !== "connect") {
          if (result.scope === "server-readonly" && request.readOnly) {
            this.rememberGrant(conversationKey, `server-readonly:${request.pluginId}`);
          } else if (result.scope === "tool") {
            this.rememberGrant(conversationKey, `tool:${request.pluginId}:${request.toolName}`);
          } else if (result.scope === "permanent-readonly" && request.readOnly) {
            daemonDb.grantMcpRule({
              owner,
              serverKey: request.pluginId,
              serverName: request.serverName,
              scopeKind: "server-readonly"
            });
            this.onUserMcpUpdated?.();
          } else if (result.scope === "permanent-tool") {
            daemonDb.grantMcpRule({
              owner,
              serverKey: request.pluginId,
              serverName: request.serverName,
              scopeKind: "tool",
              toolName: request.toolName
            });
            this.onUserMcpUpdated?.();
          }
          return { approved: true, scope: result.scope ?? "once" };
        }
        return true;
      },
      openBrowser: info => {
        turn.progress?.();
        this.connections.sendTo(ws, { type: "mcp.oauth.open", serverName: info.serverName, url: info.url, endpoint: info.endpoint });
      },
      onOAuthFinished: info => {
        turn.progress?.();
        this.connections.sendTo(ws, { type: "mcp.oauth.closed", serverName: info.serverName, endpoint: info.endpoint });
        this.onUserMcpUpdated?.();
      },
      record: () => {}, // Chat turns have no task statistics row.
      emit: event => {
        turn.progress?.();
        this.connections.sendTo(ws, { type: "mcp.progress", id: turn.id, label,
          serverName: event.serverName, toolName: event.toolName, phase: event.phase });
      }
    });
    const tools = session.forNode({ nodeId: turn.id }, access.allowed, live, {
      fixed: true, readOnly: effectiveReadOnly, grant, grantTargets: allGrantTargets
    })?.();
    if (!tools) {
      session.close();
      return unavailable();
    }
    return {
      tools,
      rule: mcpGuidance(visibleServer, contextText, undefined, { canGrant, grantTargets: allGrantTargets }),
      close: session.close
    };
  }

  /** Settings and role restrictions can only be lifted by the local user.
   * Expose a tool that surfaces a settings entry instead of only failing. */
  private settingsGate(
    turn: Turn,
    ws: WebSocket,
    _owner: string,
    label: string,
    signal: AbortSignal,
    reason: string,
    extra: Record<string, unknown> = {}
  ): ChatMcpTurn {
    const request = tool({
      description: "当 MCP 工具因沙箱、网络、专家权限或缺少初始凭证/目录配置暂不可用时调用：向用户显示直达设置或连接配置入口。",
      parameters: z.object({}).strict(),
      execute: async () => {
        signal.throwIfAborted();
        this.connections.sendTo(ws, {
          type: "mcp.settings",
          approvalId: randomUUID(),
          label,
          summary: extra.presetId ? "需要完成 MCP 服务配置后继续" : "需要调整设置后才能在对话中使用 MCP",
          detail: reason,
          ...extra
        });
        return { requested: true, reason, message: "已向用户显示配置入口；在用户完成配置并重试前不要声称已执行 MCP 操作。" };
      }
    });
    return {
      tools: { request_mcp_access: request },
      rule: mcpGuidance(false, turn.system + "\n" + turn.request, reason, { canRequestSettings: true })
    };
  }
}
