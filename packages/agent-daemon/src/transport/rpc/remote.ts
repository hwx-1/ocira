import { hostCapabilities } from "../../system/remote-capabilities.js";
import { REMOTE_ERRORS } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { remoteManager } from "../../system/remote.js";
import { remoteStream } from "../../system/remote-stream.js";
import { pushManager } from "../../system/push.js";
import type { RpcRoutes } from "./context.js";

export class RemoteRpc {
  readonly routes: RpcRoutes = {
    "remote.status": async ({ remote, reply }) => {
      if (remote) return reply({ enabled: true, capabilities: hostCapabilities() });
      // 设置页「连接 → 远程操作」：开关 / 中继连接态 / 已配对设备
      reply(await remoteManager.status());
    },
    "remote.pair": async ({ reply }) => {
      // 生成一次性限时配对码 + 端到端密钥（密钥只在返回的链接 # 片段里，不经过中继）
      reply(await remoteManager.pair());
    },
    "remote.revoke": async ({ params, reply }) => {
      const pairingId = String(params.pairingId || "");
      const result = await remoteManager.revoke(pairingId);
      remoteStream.dropPairing(pairingId);
      reply(result);
    },
    "remote.subscribe": ({ params, pairingId, reply, fail }) => {
      // 远控事件流订阅 / 续订：token 绑定 pairingId，跨配对或跨进程一律拒绝
      if (!pairingId) {
        fail({ code: REMOTE_ERRORS.STREAM_TOKEN_INVALID, message: "仅远控连接可订阅事件流" });
        return;
      }
      const headSeq = daemonDb.getMaxTaskEventSeq();
      // 客户端声明了能力位却没带 ack：说明它不支持续订语义，直接拒绝而不是静默降级
      const declared = Array.isArray(params.capabilities) ? (params.capabilities as unknown[]) : null;
      if (declared && !declared.includes("remote.events.ack.v1")) {
        fail({ code: REMOTE_ERRORS.CAPABILITY_UNSUPPORTED, message: "客户端未声明 remote.events.ack.v1" });
        return;
      }
      const resume = params.resume as { streamToken?: unknown; lastSeq?: unknown } | undefined;
      const result = resume && typeof resume.streamToken === "string"
        ? remoteStream.resume(pairingId, resume.streamToken, Number(resume.lastSeq ?? 0), headSeq)
        : remoteStream.mint(pairingId, params.taskId ? String(params.taskId) : null, headSeq);
      if (!result) {
        fail({ code: REMOTE_ERRORS.STREAM_TOKEN_INVALID, message: "streamToken 无效或已过期，请重新订阅" });
        return;
      }
      reply(result);
    },
    "remote.ack": ({ params, pairingId, reply, fail }) => {
      const result = pairingId ? remoteStream.ack(String(params.streamToken || ""), Number(params.seq ?? 0), pairingId, daemonDb.getMaxTaskEventSeq()) : null;
      if (!result) {
        fail({ code: REMOTE_ERRORS.STREAM_TOKEN_INVALID, message: "streamToken 无效或已过期" });
        return;
      }
      reply(result);
    },
    "remote.unsubscribe": ({ params, pairingId, reply }) => {
      reply({ unsubscribed: !!pairingId && remoteStream.unsubscribe(String(params.streamToken || ""), pairingId) });
    },
    "notifications.registerPush": ({ params, ws, pairingId, reply, fail }) => {
      if (!pairingId) {
        fail({ code: REMOTE_ERRORS.CAPABILITY_UNSUPPORTED, message: "仅远控连接可注册推送凭证" });
        return;
      }
      const result = remoteManager.canUpdatePush(pairingId, ws, params.platform === "harmony")
        ? pushManager.register(pairingId, params)
        : { registered: false, reason: "inactive_pairing" };
      reply(result);
    },
    "notifications.unregisterPush": ({ ws, pairingId, reply }) => {
      reply({ unregistered: pairingId && remoteManager.canUpdatePush(pairingId, ws, false) ? pushManager.unregister(pairingId) : false });
    },
    "remote.offlineQueue.drain": async ({ reply }) => {
      const stats = await remoteManager.drainOfflineCommands();
      reply(stats);
    }
  };
}
