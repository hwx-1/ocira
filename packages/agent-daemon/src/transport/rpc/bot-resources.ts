import { figmaConnectionKind, MAINSTREAM_MCP_BY_ID, parseSmartMcpInput } from "@myagent/protocol-sdk";
import os from "node:os";
import { daemonConfig } from "../../config.js";
import {
  appendBotMemory, deleteBotMemoryTopic, deleteBotSkill, listBotMemoryTopics, listBotSkills,
  readBotFile, readBotMemoryTopic, saveBotFile, saveBotMemoryTopic, saveBotSkill
} from "../../system/bot-store.js";
import {
  deleteBotMcpServer,
  deleteUserMcpServer,
  listBotMcpBindings,
  listBotMcpServers,
  listRunnableUserMcpServers,
  listUserMcpServers,
  saveBotMcpBinding,
  saveBotMcpServer,
  saveUserMcpServer
} from "../../system/bot-mcp.js";
import {
  clearMcpAuth,
  getMcpAuthStatus,
  listMcpAccounts,
  mcpAuthKey,
  readMcpConfigValues,
  removeMcpAccount,
  saveMcpAccount,
  saveMcpStaticCredentials,
  selectMcpAccount
} from "../../mcp/oauth-store.js";
import { probeMcpEndpoint } from "../../mcp/oauth.js";
import { sharedMcpPool } from "../../mcp/connection-pool.js";
import {
  discoverExternalEditorMcpServers,
  importExternalEditorMcpServer,
  searchOfficialMcpRegistry
} from "../../mcp/registry-client.js";
import { clearUserMcpStatus, listUserMcpStatuses } from "../../mcp/user-mcp-status.js";
import { modelPool } from "../../model-pool/gateway.js";
import { mcpBlocker, mcpAccess, mcpSources } from "../mcp-access.js";
import { daemonDb } from "../../db/sqlite.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class BotResourcesRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "bots" | "events">) {}

  readonly routes: RpcRoutes = {
    "bot.skills.list": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      reply(listBotSkills(bot));
    },
    "bot.skills.save": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const result = saveBotSkill(bot, String(params.skillId || ""), String(params.content ?? ""));
      this.services.bots.botProfileChanged(bot.id);
      reply(result);
    },
    "bot.skills.delete": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const deleted = deleteBotSkill(bot, String(params.skillId || ""));
      if (deleted) this.services.bots.botProfileChanged(bot.id);
      reply({ deleted });
    },
    "bot.mcp.list": ({ params, reply, clientOwner }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const selection = modelPool.selectBotModel(bot.preferred_model_id, bot.reasoning_effort);
      const access = mcpAccess([bot.expert_id]);
      const blocker = mcpBlocker() ?? (access.allowed?.length === 0 ? "expert"
        : !modelPool.supportsChatTools(selection) ? "model" : undefined);
      const botServers = listBotMcpServers(bot);
      const botNames = new Set(botServers.map(item => item.name.toLowerCase()));
      const bindings = new Map(listBotMcpBindings(bot).map(item => [item.serverId, item]));
      const sharedPluginNames = clientOwner() ? mcpSources(bot.id, bot.project_path ?? undefined, () => true).shared.tools()
        .filter(tool => (!access.allowed || access.allowed.includes(tool.qualifiedId)) &&
          (!access.readOnly || tool.annotations?.readOnlyHint && !tool.annotations.destructiveHint))
        .map(tool => tool.serverName) : [];
      const userServers = listUserMcpServers();
      const globalConnectors = userServers
        .filter(item => !botNames.has(item.name.toLowerCase()))
        .map(srv => {
          const key = srv.transport === "http" && srv.url ? mcpAuthKey({ url: srv.url }) : mcpAuthKey({ serverId: srv.id });
          const binding = bindings.get(srv.id) ?? { serverId: srv.id, enabled: true };
          return { server: srv, auth: getMcpAuthStatus(key), binding };
        });
      const sharedUserNames = clientOwner() && access.allowed?.length !== 0
        ? listRunnableUserMcpServers()
          .filter(item => !botNames.has(item.name.toLowerCase()) && bindings.get(item.id)?.enabled !== false)
          .map(item => item.name)
        : [];
      const auth = Object.fromEntries(
        botServers.map(srv => {
          const key = srv.transport === "http" && srv.url ? mcpAuthKey({ url: srv.url }) : mcpAuthKey({ serverId: srv.id });
          return [srv.id, getMcpAuthStatus(key)];
        })
      );
      reply({ botId: bot.id, servers: botServers, auth, blocker, globalConnectors,
        readOnly: access.readOnly, shared: [...new Set([...sharedPluginNames, ...sharedUserNames])] });
    },
    "bot.mcp.bind": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const serverId = String(params.serverId ?? "").trim();
      const exists = listUserMcpServers().some(item => item.id === serverId);
      if (!exists) throw new Error("未找到对应的全局 MCP 服务");
      const binding = saveBotMcpBinding(bot, {
        serverId,
        ...(params.enabled !== undefined ? { enabled: params.enabled === true } : {}),
        ...(params.accountId !== undefined
          ? { accountId: params.accountId === null ? null : String(params.accountId) }
          : {})
      });
      this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply({ botId: bot.id, binding });
    },
    "bot.mcp.save": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const server = saveBotMcpServer(bot, {
        botId: bot.id,
        id: typeof params.id === "string" ? params.id : undefined,
        name: String(params.name ?? ""),
        transport: params.transport === "http" ? "http" : "stdio",
        command: typeof params.command === "string" ? params.command : null,
        args: Array.isArray(params.args) ? params.args.map((a) => String(a)) : undefined,
        url: typeof params.url === "string" ? params.url : null,
        enabled: params.enabled !== false,
        description: typeof params.description === "string" ? params.description : undefined,
        headerKeys: Array.isArray(params.headerKeys) ? params.headerKeys.map(String) : undefined,
        bearerTokenEnvVar: typeof params.bearerTokenEnvVar === "string" ? params.bearerTokenEnvVar : undefined,
        activeAccountId: typeof params.activeAccountId === "string" ? params.activeAccountId : undefined,
        sourceKind: typeof params.sourceKind === "string" ? (params.sourceKind as "catalog" | "import" | "external" | "manual") : undefined
      });
      this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply(server);
    },
    "bot.mcp.delete": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const id = String(params.id || "");
      const deleted = deleteBotMcpServer(bot, id);
      if (deleted) {
        try { clearMcpAuth(mcpAuthKey({ serverId: id }), "credentials"); } catch { /* ignore */ }
        this.services.events.emit({ type: "bot.updated", botId: bot.id });
      }
      reply({ deleted });
    },
    "user.mcp.list": ({ reply }) => {
      const servers = listUserMcpServers();
      const auth = Object.fromEntries(
        servers.map(srv => {
          const key = srv.transport === "http" && srv.url ? mcpAuthKey({ url: srv.url }) : mcpAuthKey({ serverId: srv.id });
          return [srv.id, getMcpAuthStatus(key)];
        })
      );
      const runtime = listUserMcpStatuses(servers.map(srv => srv.id));
      reply({ servers, auth, runtime, blocker: mcpBlocker(), supportsFigmaSwitch: true });
    },
    "user.mcp.save": ({ params, reply }) => {
      const server = saveUserMcpServer({
        id: typeof params.id === "string" ? params.id : undefined,
        name: String(params.name ?? ""),
        transport: params.transport === "http" ? "http" : "stdio",
        command: typeof params.command === "string" ? params.command : null,
        args: Array.isArray(params.args) ? params.args.map((a) => String(a)) : undefined,
        url: typeof params.url === "string" ? params.url : null,
        enabled: params.enabled !== false,
        description: typeof params.description === "string" ? params.description : undefined,
        headerKeys: Array.isArray(params.headerKeys) ? params.headerKeys.map(String) : undefined,
        bearerTokenEnvVar: typeof params.bearerTokenEnvVar === "string" ? params.bearerTokenEnvVar : undefined,
        activeAccountId: typeof params.activeAccountId === "string" ? params.activeAccountId : undefined,
        sourceKind: typeof params.sourceKind === "string" ? (params.sourceKind as "catalog" | "import" | "external" | "manual") : undefined
      });
      // A result from before this save no longer describes the edited configuration.
      clearUserMcpStatus(server.id);
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      reply(server);
    },
    "user.mcp.delete": ({ params, reply }) => {
      const id = String(params.id || "");
      const deleted = deleteUserMcpServer(id);
      if (deleted) {
        clearUserMcpStatus(id);
        try { clearMcpAuth(mcpAuthKey({ serverId: id }), "credentials"); } catch { /* ignore */ }
        this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      }
      reply({ deleted });
    },
    "mcp.probe": async ({ params, reply }) => {
      const url = String(params.url ?? "").trim();
      if (!url) throw new Error("请填写有效的 MCP URL");
      const probe = await probeMcpEndpoint(url, AbortSignal.timeout(8_000));
      reply(probe);
    },
    "mcp.import.parse": async ({ params, reply }) => {
      const input = String(params.input ?? "");
      if (!input.trim()) throw new Error("请输入 MCP URL、JSON、Codex TOML 或启动命令");
      if (input.length > 131_072) throw new Error("粘贴的配置内容过长");
      const parsed = parseSmartMcpInput(input);
      if (!parsed || !parsed.servers.length) {
        reply({ recognized: false, format: null, servers: [], warnings: ["未能识别为有效的 MCP 配置，请粘贴 URL、JSON、Codex TOML、npx/uvx/claude/codex 命令或 Deep Link"] });
        return;
      }
      const shouldProbe = params.probe !== false && parsed.servers.length === 1 && parsed.servers[0].transport === "http" && Boolean(parsed.servers[0].url);
      const probe = shouldProbe ? await probeMcpEndpoint(parsed.servers[0].url!, AbortSignal.timeout(8_000)) : undefined;
      // NEVER echo raw inline secret values back over RPC!
      const safeServers = parsed.servers.map((srv) => {
        const inlineSecretCount =
          (srv.inlineSecrets?.bearerToken ? 1 : 0) +
          Object.keys(srv.inlineSecrets?.headers ?? {}).length +
          Object.keys(srv.inlineSecrets?.env ?? {}).length;
        return {
          name: srv.name,
          transport: srv.transport,
          ...(srv.url ? { url: srv.url } : {}),
          ...(srv.command ? { command: srv.command, args: srv.args ?? [] } : {}),
          ...(srv.cwd ? { cwd: srv.cwd } : {}),
          ...(srv.description ? { description: srv.description } : {}),
          ...(srv.bearerTokenEnvVar ? { bearerTokenEnvVar: srv.bearerTokenEnvVar } : {}),
          envKeys: srv.envKeys,
          headerKeys: srv.headerKeys,
          ...(srv.matchedPresetId ? { matchedPresetId: srv.matchedPresetId } : {}),
          hasInlineSecrets: inlineSecretCount > 0,
          inlineSecretCount
        };
      });
      reply({ recognized: true, format: parsed.format, servers: safeServers, warnings: parsed.warnings, ...(probe ? { probe } : {}) });
    },
    "mcp.import.commit": ({ params, reply }) => {
      const input = String(params.input ?? "");
      if (!input.trim()) throw new Error("缺少待导入的 MCP 配置内容");
      if (input.length > 131_072) throw new Error("配置内容过长");
      const parsed = parseSmartMcpInput(input);
      if (!parsed || !parsed.servers.length) throw new Error("无法解析为有效的 MCP 服务配置");
      const hasStdio = parsed.servers.some((s) => s.transport === "stdio");
      if (hasStdio && params.confirmed !== true) {
        throw new Error("导入本机命令型 MCP 前需要确认允许启动命令");
      }
      const botId = typeof params.botId === "string" && params.botId.trim() ? params.botId.trim() : undefined;
      const bot = botId ? this.services.bots.requireBot(botId) : undefined;
      const saved: ReturnType<typeof saveUserMcpServer>[] = [];
      const auth: Record<string, ReturnType<typeof getMcpAuthStatus>> = {};
      let importedSecrets = 0;

      for (const entry of parsed.servers) {
        const basePayload = {
          name: entry.name,
          transport: entry.transport,
          command: entry.transport === "stdio" ? (entry.command ?? null) : null,
          args: entry.transport === "stdio" ? (entry.args ?? []) : [],
          url: entry.transport === "http" ? (entry.url ?? null) : null,
          enabled: true,
          description: entry.description ?? "",
          ...(entry.headerKeys.length ? { headerKeys: entry.headerKeys } : {}),
          ...(entry.bearerTokenEnvVar ? { bearerTokenEnvVar: entry.bearerTokenEnvVar } : {}),
          sourceKind: "import" as const
        };
        const record = bot
          ? saveBotMcpServer(bot, { ...basePayload, botId: bot.id })
          : saveUserMcpServer(basePayload);
        if (!bot) clearUserMcpStatus(record.id);
        const key = record.transport === "http" && record.url
          ? mcpAuthKey({ url: record.url })
          : mcpAuthKey({ serverId: record.id });
        if (entry.inlineSecrets) {
          const count =
            (entry.inlineSecrets.bearerToken ? 1 : 0) +
            Object.keys(entry.inlineSecrets.headers ?? {}).length +
            Object.keys(entry.inlineSecrets.env ?? {}).length;
          if (count > 0) {
            importedSecrets += count;
            saveMcpStaticCredentials(key, {
              ...(entry.inlineSecrets.bearerToken ? { bearerToken: entry.inlineSecrets.bearerToken } : {}),
              ...(entry.inlineSecrets.headers ? { headers: entry.inlineSecrets.headers } : {}),
              ...(entry.inlineSecrets.env ? { env: entry.inlineSecrets.env } : {})
            });
            sharedMcpPool.invalidateUrl(key);
          }
        }
        saved.push(record);
        auth[record.id] = getMcpAuthStatus(key);
      }

      if (bot) this.services.events.emit({ type: "bot.updated", botId: bot.id });
      else this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      reply({ format: parsed.format, servers: saved, auth, importedSecrets, warnings: parsed.warnings });
    },
    "mcp.external.discover": async ({ params, reply }) => {
      const botId = typeof params.botId === "string" && params.botId.trim() ? params.botId.trim() : undefined;
      const bot = botId ? this.services.bots.requireBot(botId) : undefined;
      const configured = bot ? [...listBotMcpServers(bot), ...listUserMcpServers()] : listUserMcpServers();
      const projectPaths = Array.isArray(params.projectPaths)
        ? params.projectPaths.map(String)
        : daemonDb.listProjects().map((p) => p.path);
      const items = await discoverExternalEditorMcpServers({
        home: os.homedir(),
        myagentHome: daemonConfig.homeDir,
        projectPaths,
        configuredServers: configured
      });
      reply({ items });
    },
    "mcp.external.import": ({ params, reply }) => {
      const rawItems = Array.isArray(params.items)
        ? params.items
        : params.configPath && params.serverName
          ? [{ configPath: params.configPath, serverName: params.serverName, projectSelection: params.projectSelection }]
          : [];
      if (!rawItems.length) throw new Error("请选择至少一个要导入的外部 MCP 服务");
      const botId = typeof params.botId === "string" && params.botId.trim() ? params.botId.trim() : undefined;
      const bot = botId ? this.services.bots.requireBot(botId) : undefined;
      const imported: Array<{ server: ReturnType<typeof saveUserMcpServer>; auth: ReturnType<typeof getMcpAuthStatus>; migratedSecrets: number }> = [];
      const errors: Array<{ serverName: string; error: string }> = [];

      for (const item of rawItems as Array<Record<string, unknown>>) {
        const serverName = String(item.serverName ?? item.name ?? "").trim();
        const configPath = String(item.configPath ?? "").trim();
        const projectSelection = typeof item.projectSelection === "string" ? item.projectSelection : undefined;
        if (!serverName || !configPath) continue;
        try {
          const res = importExternalEditorMcpServer({ configPath, serverName, projectSelection, bot });
          if (!bot) clearUserMcpStatus(res.server.id);
          imported.push(res);
        } catch (err) {
          errors.push({ serverName, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (imported.length) {
        if (bot) this.services.events.emit({ type: "bot.updated", botId: bot.id });
        else this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      }
      reply({ imported, errors });
    },
    "mcp.registry.search": async ({ params, reply }) => {
      const query = String(params.query ?? "");
      const limit = typeof params.limit === "number" ? params.limit : undefined;
      const result = await searchOfficialMcpRegistry(query, { limit });
      reply(result);
    },
    "mcp.grants.list": ({ clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      reply({ grants: daemonDb.listMcpRules(owner) });
    },
    "mcp.grants.revoke": ({ params, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("仅支持本机桌面端");
      if (params.clearAll === true) {
        const cleared = daemonDb.clearMcpRules(owner);
        this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
        reply({ revoked: cleared > 0, cleared, grants: [] });
        return;
      }
      const id = String(params.id ?? "").trim();
      if (!id) throw new Error("缺少授权规则 ID");
      const revoked = daemonDb.revokeMcpRule(id, owner);
      if (revoked) this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      reply({ revoked, grants: daemonDb.listMcpRules(owner) });
    },
    "mcp.auth.status": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined,
        pluginId: typeof params.pluginId === "string" ? params.pluginId : undefined
      });
      reply({ key, status: getMcpAuthStatus(key), configValues: readMcpConfigValues(key) });
    },
    "mcp.auth.save": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined,
        pluginId: typeof params.pluginId === "string" ? params.pluginId : undefined
      });
      if (params.replaceHttpAuth === true) {
        const prior = listUserMcpServers().find(row => row.id === params.figmaServerId);
        if (!prior?.enabled || !figmaConnectionKind(prior) || prior.url !== params.previousUrl ||
            prior.updatedAt !== params.previousUpdatedAt || mcpBlocker() ||
            key !== mcpAuthKey({ url: MAINSTREAM_MCP_BY_ID["figma-remote"].url }) ||
            getMcpAuthStatus(key).updatedAt !== params.previousAuthAt ||
            listUserMcpServers().some(row => row.id !== prior.id && figmaConnectionKind(row) === "figma-remote")) {
          throw new Error("连接配置已变化，请重新打开 Figma 设置");
        }
      }
      const mapNullableStrings = (raw: unknown) =>
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? Object.fromEntries(
              Object.entries(raw as Record<string, unknown>).map(([k, v]) => [
                k,
                v === null || v === undefined ? null : String(v)
              ])
            )
          : undefined;
      const rawEnv = mapNullableStrings(params.env);
      const rawHeaders = mapNullableStrings(params.headers);
      const rawConfig = mapNullableStrings(params.config);
      const status = saveMcpStaticCredentials(key, {
        replaceHttpAuth: params.replaceHttpAuth === true,
        ...(params.bearerToken !== undefined
          ? { bearerToken: params.bearerToken === null ? null : String(params.bearerToken) }
          : {}),
        ...(params.clientId !== undefined
          ? { clientId: params.clientId === null ? null : String(params.clientId) }
          : {}),
        ...(params.clientSecret !== undefined
          ? { clientSecret: params.clientSecret === null ? null : String(params.clientSecret) }
          : {}),
        ...(rawEnv ? { env: rawEnv } : {}),
        ...(rawHeaders ? { headers: rawHeaders } : {}),
        ...(rawConfig ? { config: rawConfig } : {})
      });
      sharedMcpPool.invalidateUrl(key);
      if (params.replaceHttpAuth === true) {
        for (const row of listUserMcpServers()) {
          if (figmaConnectionKind(row) === "figma-remote") clearUserMcpStatus(row.id);
        }
      }
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      reply({ key, status });
    },
    "mcp.auth.accounts": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined,
        pluginId: typeof params.pluginId === "string" ? params.pluginId : undefined
      });
      const status = getMcpAuthStatus(key);
      reply({ key, accounts: listMcpAccounts(key), activeAccountId: status.activeAccountId });
    },
    "mcp.auth.saveAccount": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined,
        pluginId: typeof params.pluginId === "string" ? params.pluginId : undefined
      });
      const status = saveMcpAccount(key, {
        id: typeof params.id === "string" ? params.id : undefined,
        label: String(params.label ?? "默认账号"),
        identity: typeof params.identity === "string" ? params.identity : undefined,
        bearerToken: typeof params.bearerToken === "string" ? params.bearerToken : undefined,
        activate: params.activate !== false
      });
      sharedMcpPool.invalidateUrl(key);
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      reply({ key, status });
    },
    "mcp.auth.selectAccount": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined,
        pluginId: typeof params.pluginId === "string" ? params.pluginId : undefined
      });
      const accountId = String(params.accountId ?? "").trim();
      if (!accountId) throw new Error("缺少 accountId");
      const status = selectMcpAccount(key, accountId);
      sharedMcpPool.invalidateUrl(key);
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      reply({ key, status });
    },
    "mcp.auth.removeAccount": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined,
        pluginId: typeof params.pluginId === "string" ? params.pluginId : undefined
      });
      const accountId = String(params.accountId ?? "").trim();
      if (!accountId) throw new Error("缺少 accountId");
      const status = removeMcpAccount(key, accountId);
      sharedMcpPool.invalidateUrl(key);
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      reply({ key, status });
    },
    "mcp.auth.clear": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined,
        pluginId: typeof params.pluginId === "string" ? params.pluginId : undefined
      });
      const scope =
        params.scope === "oauth" || params.scope === "credentials" ? params.scope : "all";
      const cleared = clearMcpAuth(key, scope);
      if (cleared) {
        sharedMcpPool.invalidateUrl(key);
        for (const srv of listUserMcpServers()) {
          const srvKey = srv.transport === "http" && srv.url ? mcpAuthKey({ url: srv.url }) : mcpAuthKey({ serverId: srv.id });
          if (srvKey === key) clearUserMcpStatus(srv.id);
        }
        this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      }
      reply({ cleared, status: getMcpAuthStatus(key) });
    },
    "bot.memory.topics": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      reply(listBotMemoryTopics(bot));
    },
    "bot.memory.topic.get": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      reply(readBotMemoryTopic(bot, String(params.topic || "")));
    },
    "bot.memory.topic.save": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const result = saveBotMemoryTopic(bot, String(params.topic || ""), String(params.content ?? ""));
      this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply(result);
    },
    "bot.memory.topic.delete": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const deleted = deleteBotMemoryTopic(bot, String(params.topic || ""));
      if (deleted) this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply({ deleted });
    },
    "bot.memory.append": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const result = appendBotMemory(bot, String(params.entry || ""));
      this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply(result);
    },
    "bot.files.get": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const file = params.file === "MEMORY.md" ? "MEMORY.md" : params.file === "SOUL.md" ? "SOUL.md" : null;
      if (!file) throw new Error("file 必须为 SOUL.md 或 MEMORY.md");
      reply(readBotFile(bot, file));
    },
    "bot.files.save": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const file = params.file === "MEMORY.md" ? "MEMORY.md" : params.file === "SOUL.md" ? "SOUL.md" : null;
      if (!file) throw new Error("file 必须为 SOUL.md 或 MEMORY.md");
      if (typeof params.content !== "string") throw new Error("文件内容必须是字符串");
      const result = saveBotFile(bot, file, params.content);
      daemonDb.touchBotFiles(bot.id);
      if (file === "SOUL.md") this.services.bots.botProfileChanged(bot.id);
      else this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply(result);
    }
  };
}
