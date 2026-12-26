import { namedAgentOwner } from "../named-agent-runtime.js";
import { modelPool } from "../../model-pool/gateway.js";
import { buildAccountOverview } from "../../system/account.js";
import { buildUsageStats } from "../../system/usage.js";
import { cloudSession } from "../../system/cloud-session.js";
import { historySync } from "../../system/history-sync.js";
import { remoteManager } from "../../system/remote.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class AccountRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "bots" | "chat" | "events" | "memory" | "tasks">) {}

  readonly routes: RpcRoutes = {
    "account.overview": ({ reply }) => {
      reply(buildAccountOverview());
    },
    "usage.stats": ({ params, reply }) => {
      const days = Math.max(1, Math.min(365, Number(params.days ?? 30) || 30));
      const taskId = params.taskId ? String(params.taskId) : undefined;
      reply(buildUsageStats(days, taskId));
    },
    "cloud.status": ({ reply }) => {
      reply(cloudSession.status());
    },
    "cloud.session": async ({ params, reply }) => {
      // 桌面端登录云账号后把会话交给本机引擎：云网关官方模型随之可用（无需设备接入凭证）
      historySync.beforeCloudSessionChange();
      const previousMemoryOwner = namedAgentOwner();
      cloudSession.set(String(params.cloudUrl ?? ""), params.session ?? null);
      modelPool.platform.checkOwner();
      if (previousMemoryOwner !== namedAgentOwner()) {
        this.services.tasks.ownerChanged(previousMemoryOwner);
        this.services.memory.summaries?.invalidate();
        this.services.tasks.state.clearMemoryCandidates();
        this.services.events.emit({ type: "memory.updated" });
      }
      this.services.chat.namedAgents.interruptDisconnected();
      modelPool.clearContextSummaries();
      this.services.bots.botSync.onSessionChanged();
      historySync.onCloudSessionChanged();
      await modelPool.syncCloudModels();
      // 账号变化会影响远程操作：换号后旧配对作废并按新账号重连
      await remoteManager.handleCloudSessionChanged();
      this.services.events.broadcast({ type: "models.updated" });
      // 同步过程中 refreshToken 可能已失效并被清除，必须回读最新状态
      reply(cloudSession.status());
    },
    "cloud.token": async ({ reply }) => {
      // 云账号凭证的唯一持有者是本机引擎：桌面端计费/用量接口统一从这里取 accessToken，
      // 避免桌面与引擎各持一份旋转 refreshToken 并发刷新触发云端「重放 → 全端下线」。
      const accessToken = await cloudSession.getAccessToken();
      if (!accessToken) {
        await modelPool.syncCloudModels();
        this.services.events.broadcast({ type: "models.updated" });
      }
      reply({ accessToken, status: cloudSession.status() });
    },
    "history.syncStatus": ({ reply }) => {
      reply(historySync.getStatus());
    },
    "history.syncNow": ({ reply }) => {
      reply(historySync.syncNow());
    }
  };
}
