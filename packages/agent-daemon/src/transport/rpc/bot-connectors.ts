import { deleteBotConnector, listBotConnectors, saveBotConnector, sendConnectorReply } from "../../system/bot-connectors.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class BotConnectorsRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "bots" | "events">) {}

  readonly routes: RpcRoutes = {
    "bot.connectors.list": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      reply({ botId: bot.id, connectors: listBotConnectors(bot) });
    },
    "bot.connectors.save": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const provider = String(params.provider ?? "") as "github" | "slack" | "feishu" | "linear";
      const saved = saveBotConnector(bot, {
        botId: bot.id,
        id: typeof params.id === "string" ? params.id : undefined,
        provider,
        name: typeof params.name === "string" ? params.name : undefined,
        workspace: typeof params.workspace === "string" ? params.workspace : undefined,
        channelOrRepo: typeof params.channelOrRepo === "string" ? params.channelOrRepo : undefined,
        token: typeof params.token === "string" ? params.token : undefined,
        webhookUrl: typeof params.webhookUrl === "string" ? params.webhookUrl : undefined,
        replyMode: params.replyMode === "chat" ? "chat" : "thread",
        enabled: params.enabled === undefined ? undefined : params.enabled !== false
      });
      this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply(saved);
    },
    "bot.connectors.delete": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const deleted = deleteBotConnector(bot, String(params.id || ""));
      if (deleted) this.services.events.emit({ type: "bot.updated", botId: bot.id });
      reply({ deleted });
    },
    "bot.connectors.test": ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const connectorId = String(params.connectorId || params.id || "");
      const connector = listBotConnectors(bot).find((c) => c.id === connectorId);
      if (!connector) throw new Error(`未找到连接器: ${connectorId}`);
      reply({
        ok: connector.configured && connector.enabled,
        connector,
        message: !connector.enabled
          ? "连接器已停用"
          : connector.configured
            ? `配置就绪（${connector.provider} · 身份=${connector.identityMode}）`
            : "尚未填写凭证 Token 或 Webhook URL"
      });
    },
    "bot.connectors.reply": async ({ params, reply }) => {
      const bot = this.services.bots.requireBot(String(params.botId || ""));
      const res = await sendConnectorReply(bot, {
        connectorId: String(params.connectorId || ""),
        target: String(params.target || ""),
        text: String(params.text || ""),
        threadId: typeof params.threadId === "string" ? params.threadId : undefined,
        requestedBy: typeof params.requestedBy === "string" ? params.requestedBy : undefined,
        isOwner: params.isOwner !== false
      });
      reply(res);
    }
  };
}
