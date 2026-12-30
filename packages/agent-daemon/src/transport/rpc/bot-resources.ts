import { figmaConnectionKind, MAINSTREAM_MCP_BY_ID } from "@myagent/protocol-sdk";
import {
  appendBotMemory, deleteBotMemoryTopic, deleteBotSkill, listBotMemoryTopics, listBotSkills,
  readBotFile, readBotMemoryTopic, saveBotFile, saveBotMemoryTopic, saveBotSkill
} from "../../system/bot-store.js";
import {
  deleteBotMcpServer,
  deleteUserMcpServer,
  listBotMcpServers,
  listRunnableUserMcpServers,
  listUserMcpServers,
  saveBotMcpServer,
  saveUserMcpServer
} from "../../system/bot-mcp.js";
import {
  clearMcpAuth,
  getMcpAuthStatus,
  mcpAuthKey,
  saveMcpStaticCredentials
} from "../../mcp/oauth-store.js";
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
      const sharedPluginNames = clientOwner() ? mcpSources(bot.id, bot.project_path ?? undefined, () => true).shared.tools()
        .filter(tool => (!access.allowed || access.allowed.includes(tool.qualifiedId)) &&
          (!access.readOnly || tool.annotations?.readOnlyHint && !tool.annotations.destructiveHint))
        .map(tool => tool.serverName) : [];
      const sharedUserNames = clientOwner() && access.allowed?.length !== 0
        ? listRunnableUserMcpServers()
          .filter(item => !botNames.has(item.name.toLowerCase()))
          .map(item => item.name)
        : [];
      const auth = Object.fromEntries(
        botServers.map(srv => {
          const key = srv.transport === "http" && srv.url ? mcpAuthKey({ url: srv.url }) : mcpAuthKey({ serverId: srv.id });
          return [srv.id, getMcpAuthStatus(key)];
        })
      );
      reply({ botId: bot.id, servers: botServers, auth, blocker,
        readOnly: access.readOnly, shared: [...new Set([...sharedPluginNames, ...sharedUserNames])] });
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
        description: typeof params.description === "string" ? params.description : undefined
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
        description: typeof params.description === "string" ? params.description : undefined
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
    "mcp.auth.status": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined
      });
      reply({ key, status: getMcpAuthStatus(key) });
    },
    "mcp.auth.save": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined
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
      const rawEnv =
        params.env && typeof params.env === "object" && !Array.isArray(params.env)
          ? Object.fromEntries(
              Object.entries(params.env as Record<string, unknown>).map(([k, v]) => [
                k,
                v === null || v === undefined ? null : String(v)
              ])
            )
          : undefined;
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
        ...(rawEnv ? { env: rawEnv } : {})
      });
      if (params.replaceHttpAuth === true) {
        for (const row of listUserMcpServers()) {
          if (figmaConnectionKind(row) === "figma-remote") clearUserMcpStatus(row.id);
        }
      }
      this.services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      reply({ key, status });
    },
    "mcp.auth.clear": ({ params, reply }) => {
      const key = mcpAuthKey({
        key: typeof params.key === "string" ? params.key : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        serverId: typeof params.serverId === "string" ? params.serverId : undefined
      });
      const scope =
        params.scope === "oauth" || params.scope === "credentials" ? params.scope : "all";
      const cleared = clearMcpAuth(key, scope);
      if (cleared) {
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
