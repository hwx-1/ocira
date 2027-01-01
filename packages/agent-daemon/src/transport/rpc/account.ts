import { namedAgentOwner } from "../named-agent-runtime.js";
import { modelPool } from "../../model-pool/gateway.js";
import { buildAccountOverview } from "../../system/account.js";
import { buildUsageStats } from "../../system/usage.js";
import { cloudSession } from "../../system/cloud-session.js";
import { historySync } from "../../system/history-sync.js";
import { remoteManager } from "../../system/remote.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { desktopBilling, readDesktopHistory } from "../../system/cloud-desktop.js";
import { CloudRelay } from "../../system/cloud-relay.js";
import { guardRoutes, type RpcRoutes } from "./context.js";

export class AccountRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "bots" | "chat" | "events" | "memory" | "tasks" | "updatePush">) {}

  start() {
    return cloudSession.onTransition(() => {
      historySync.beforeCloudSessionChange();
      const previousMemoryOwner = namedAgentOwner();
      return () => {
        modelPool.platform.checkOwner();
        if (cloudSession.status().linked) {
          void modelPool.platform.restore().catch(() => console.warn("[Cloud] 平台模型尚未恢复"));
        }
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
        // 旧账号的更新推送通道作废：丢弃去重状态并按需重新建连
        this.services.updatePush.onCloudSessionChanged();
        this.services.events.broadcast({ type: "cloud.changed" });
        // Local identity has changed. Network availability must not block login or sign-out.
        void modelPool.syncCloudModels().then(() => this.services.events.broadcast({ type: "models.updated" }))
          .catch(() => console.warn("[Cloud] 云模型目录暂时不可用"));
        void remoteManager.handleCloudSessionChanged().catch(() => console.warn("[Cloud] 远程连接暂未恢复"));
      };
    });
  }

  readonly routes: RpcRoutes = {
    "account.overview": ({ reply }) => {
      reply(buildAccountOverview());
    },
    "usage.stats": ({ params, reply }) => {
      const days = Math.max(1, Math.min(365, Number(params.days ?? 30) || 30));
      const taskId = params.taskId ? String(params.taskId) : undefined;
      reply(buildUsageStats(days, taskId));
    },
    ...guardRoutes(({ localClient, remote }) => {
      if (remote || !localClient) throw new Error("云会话仅限本机客户端");
    }, {
      "cloud.status": ({ reply }) => reply(cloudSession.status()),
      "cloud.session": async ({ params, reply }) => {
        if (params.session === undefined) throw new Error("缺少云账号会话");
        if (params.expectedSessionId !== undefined && params.expectedSessionId !== cloudSession.status().sessionId) {
          throw new Error("云账号已切换，请刷新后重试");
        }
        if (params.session === null) await cloudSession.logout();
        else await cloudSession.login(String(params.cloudUrl ?? ""), params.session);
        reply(cloudSession.status());
      },
      "cloud.history": async ({ params, reply }) => reply(await readDesktopHistory(new CloudRelay(cloudSession), params)),
      "cloud.billing": async ({ params, reply }) => reply(await desktopBilling(new CloudRelay(cloudSession), params)),
      // 桌面端更新推送：订阅引用计数（首个监听者建连，最后一个离开即断开）
      "update.watch": ({ reply }) => reply(this.services.updatePush.watch()),
      "update.unwatch": ({ reply }) => reply(this.services.updatePush.unwatch())
    }),
    "history.syncStatus": ({ reply }) => {
      reply(historySync.getStatus());
    },
    "history.syncNow": ({ reply }) => {
      reply(historySync.syncNow());
    }
  };
}
