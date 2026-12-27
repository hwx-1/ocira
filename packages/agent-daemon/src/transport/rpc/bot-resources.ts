import {
  appendBotMemory, deleteBotMemoryTopic, deleteBotSkill, listBotMemoryTopics, listBotSkills,
  readBotFile, readBotMemoryTopic, saveBotFile, saveBotMemoryTopic, saveBotSkill
} from "../../system/bot-store.js";
import { deleteBotMcpServer, listBotMcpServers, saveBotMcpServer } from "../../system/bot-mcp.js";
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
      const shared = clientOwner() ? mcpSources(bot.id, bot.project_path ?? undefined, () => true).shared.tools()
        .filter(tool => (!access.allowed || access.allowed.includes(tool.qualifiedId)) &&
          (!access.readOnly || tool.annotations?.readOnlyHint && !tool.annotations.destructiveHint)) : [];
      reply({ botId: bot.id, servers: listBotMcpServers(bot), blocker,
        readOnly: access.readOnly, shared: [...new Set(shared.map(tool => tool.serverName))] });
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
      const deleted = deleteBotMcpServer(bot, String(params.id || ""));
      if (deleted) this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply({ deleted });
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
