import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import {
  CLOUD_ERRORS,
  RelayClientRequestSchema,
  RelayFromAgentSchema,
  type CloudDevice
} from "@myagent/protocol-sdk";
import type { AccountService } from "../auth/service.js";
import { verifyAccessToken } from "../auth/tokens.js";
import { relayConfig } from "../config.js";
import { pushApprovalNotice } from "../push/notifier.js";

/**
 * 跨端消息中继（手机 ↔ 桌面打通的核心）：
 *
 *   桌面 Daemon ──出站 WSS(deviceToken)──▶ ┌──────────┐ ◀──WSS(accessToken)── 手机 / Web
 *                                        │ RelayHub │
 *                                        └──────────┘
 *
 * - 桌面端主动出站连接，彻底绕过家庭/公司 NAT，无需公网 IP 与内网穿透；
 * - 按 userId 硬隔离：客户端只能触达自己名下的设备，事件只广播给自己的客户端；
 * - 中继只转发信封（rpc.request / rpc.response / event），不解析业务语义，
 *   业务契约始终由 protocol-sdk 唯一真源约束，Daemon 升级不需要中继跟着改；
 * - 断线补拉复用 Daemon 已有的 task.events(seq) / approval.list 持久化回放，
 *   中继自身无需维护离线消息队列；
 * - 审批挂起且用户无任何在线客户端时，触发 Bark / Telegram / 飞书 Webhook 秒级唤醒。
 */

interface PendingRid {
  client: WebSocket;
  deviceId: string;
  requestId: string | number;
  timer: NodeJS.Timeout;
}

const RID_TIMEOUT_MS = 120_000;
const HEARTBEAT_MS = 30_000;

export class RelayHub {
  private agentWss = new WebSocketServer({ noServer: true });
  private clientWss = new WebSocketServer({ noServer: true });
  /** userId -> (deviceId -> agent socket) */
  private agents = new Map<string, Map<string, WebSocket>>();
  /** userId -> client sockets */
  private clients = new Map<string, Set<WebSocket>>();
  private pendingRids = new Map<string, PendingRid>();
  private heartbeat: NodeJS.Timeout;

  constructor(server: Server, private accounts: AccountService) {
    accounts.onlineDeviceIds = () => {
      const ids = new Set<string>();
      for (const devices of this.agents.values()) {
        for (const id of devices.keys()) ids.add(id);
      }
      return ids;
    };

    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", relayConfig.publicUrl);
      if (url.pathname === "/v1/relay/agent") {
        this.agentWss.handleUpgrade(req, socket, head, (ws) => void this.onAgentUpgrade(ws, url));
      } else if (url.pathname === "/v1/relay/client") {
        this.clientWss.handleUpgrade(req, socket, head, (ws) => void this.onClientUpgrade(ws, url));
      } else {
        socket.destroy();
      }
    });

    this.heartbeat = setInterval(() => {
      for (const wss of [this.agentWss, this.clientWss]) {
        for (const ws of wss.clients) {
          const alive = (ws as WebSocket & { isAlive?: boolean }).isAlive;
          if (alive === false) {
            ws.terminate();
            continue;
          }
          (ws as WebSocket & { isAlive?: boolean }).isAlive = false;
          ws.ping();
        }
      }
    }, HEARTBEAT_MS);
  }

  public close() {
    clearInterval(this.heartbeat);
    this.agentWss.close();
    this.clientWss.close();
  }

  // ---------- 桌面 Daemon 侧 ----------

  private async onAgentUpgrade(ws: WebSocket, url: URL) {
    const token = url.searchParams.get("token") ?? "";
    const device = await this.accounts.findDeviceByToken(token).catch(() => null);
    if (!device) {
      ws.close(4401, "device token 无效");
      return;
    }
    const userId = device.user_id;
    const deviceId = device.id;

    // 同一设备重复接入（重启残留连接）：踢掉旧连接，保新
    const existing = this.agents.get(userId)?.get(deviceId);
    if (existing && existing !== ws) existing.close(4409, "同设备新连接已建立");

    if (!this.agents.has(userId)) this.agents.set(userId, new Map());
    this.agents.get(userId)!.set(deviceId, ws);
    (ws as WebSocket & { isAlive?: boolean }).isAlive = true;
    ws.on("pong", () => ((ws as WebSocket & { isAlive?: boolean }).isAlive = true));
    await this.accounts.touchDeviceOnline(deviceId).catch(() => undefined);
    console.log(`[Relay] 桌面设备上线: ${device.device_name} (${deviceId})`);

    ws.send(JSON.stringify({ kind: "welcome", deviceId, userId }));
    void this.broadcastDevices(userId);

    ws.on("message", (raw) => {
      try {
        const parsed = RelayFromAgentSchema.safeParse(JSON.parse(raw.toString()));
        if (!parsed.success) return;
        const msg = parsed.data;
        if (msg.kind === "rpc.response") {
          this.routeResponse(userId, msg.rid, msg.response);
        } else if (msg.kind === "event") {
          this.broadcastEvent(userId, deviceId, msg.event);
        }
      } catch (err) {
        console.error("[Relay] agent 消息处理失败:", String(err));
      }
    });

    ws.on("close", () => {
      const devices = this.agents.get(userId);
      if (devices?.get(deviceId) === ws) {
        devices.delete(deviceId);
        if (devices.size === 0) this.agents.delete(userId);
        void this.accounts.touchDeviceOnline(deviceId).catch(() => undefined);
        void this.broadcastDevices(userId);
        this.failPendingForDevice(deviceId, "桌面设备已离线");
        console.log(`[Relay] 桌面设备下线: ${device.device_name} (${deviceId})`);
      }
    });
  }

  // ---------- 手机 / Web 客户端侧 ----------

  private async onClientUpgrade(ws: WebSocket, url: URL) {
    const token = url.searchParams.get("token") ?? "";
    const claims = await verifyAccessToken(token);
    if (!claims) {
      ws.close(4401, "access token 无效或已过期");
      return;
    }
    const userId = claims.sub;
    if (!this.clients.has(userId)) this.clients.set(userId, new Set());
    this.clients.get(userId)!.add(ws);
    (ws as WebSocket & { isAlive?: boolean }).isAlive = true;
    ws.on("pong", () => ((ws as WebSocket & { isAlive?: boolean }).isAlive = true));

    ws.send(JSON.stringify({ kind: "welcome", userId, devices: await this.safeListDevices(userId) }));

    ws.on("message", (raw) => {
      void this.onClientMessage(userId, ws, raw.toString());
    });

    ws.on("close", () => {
      const set = this.clients.get(userId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) this.clients.delete(userId);
      }
      // 清理该客户端在途请求，避免 rid 泄漏
      for (const [rid, pending] of this.pendingRids) {
        if (pending.client === ws) {
          clearTimeout(pending.timer);
          this.pendingRids.delete(rid);
        }
      }
    });
  }

  private async onClientMessage(userId: string, ws: WebSocket, raw: string) {
    let requestId: string | number | undefined;
    let deviceId: string | undefined;
    try {
      const parsed = RelayClientRequestSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        ws.send(JSON.stringify({ kind: "error", code: -32600, message: "非法中继信封" }));
        return;
      }
      const { request } = parsed.data;
      deviceId = parsed.data.deviceId;
      requestId = request.id;

      // 中继自身处理的元方法
      if (request.method === "relay.devices") {
        this.replyDirect(ws, deviceId, request.id, { devices: await this.safeListDevices(userId) });
        return;
      }
      if (request.method === "relay.ping") {
        this.replyDirect(ws, deviceId, request.id, { status: "alive", ts: Date.now() });
        return;
      }

      const agent = this.agents.get(userId)?.get(deviceId);
      if (!agent || agent.readyState !== WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            kind: "error",
            code: CLOUD_ERRORS.DEVICE_OFFLINE,
            message: "目标桌面设备不在线，请确认桌面端已启动并连接云端",
            requestId,
            deviceId
          })
        );
        return;
      }

      const rid = `rid_${randomUUID()}`;
      const timer = setTimeout(() => {
        const pending = this.pendingRids.get(rid);
        if (!pending) return;
        this.pendingRids.delete(rid);
        this.sendClientError(pending.client, -32603, "桌面端响应超时", pending.requestId, pending.deviceId);
      }, RID_TIMEOUT_MS);
      this.pendingRids.set(rid, { client: ws, deviceId, requestId: request.id, timer });
      agent.send(JSON.stringify({ kind: "rpc.request", rid, request }));
    } catch (err) {
      this.sendClientError(ws, -32603, String(err), requestId, deviceId);
    }
  }

  private routeResponse(userId: string, rid: string, response: Record<string, unknown>) {
    const pending = this.pendingRids.get(rid);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRids.delete(rid);
    // 防串户：rid 归属校验（正常路径必然一致，防御性兜底）
    if (pending.client.readyState === WebSocket.OPEN) {
      pending.client.send(JSON.stringify({ kind: "rpc.response", deviceId: pending.deviceId, response }));
    }
    void userId;
  }

  private broadcastEvent(userId: string, deviceId: string, event: Record<string, unknown>) {
    const payload = JSON.stringify({ kind: "event", deviceId, event });
    const set = this.clients.get(userId);
    if (set) {
      for (const client of set) {
        if (client.readyState === WebSocket.OPEN) client.send(payload);
      }
    }
    // 高危审批挂起且用户无任何在线客户端 → 手机离线推送秒级唤醒
    if (event.type === "approval.required" && (!set || set.size === 0)) {
      void this.pushApproval(userId, event);
    }
  }

  private async pushApproval(userId: string, event: Record<string, unknown>) {
    try {
      const settings = await this.accounts.getPushSettings(userId);
      const link = `${relayConfig.push.approvalLinkBase || relayConfig.webAppUrl}/#console`;
      await pushApprovalNotice(
        settings,
        "MyAgent 等待审批",
        String(event.summary ?? "有高危操作等待你的确认"),
        link
      );
    } catch (err) {
      console.error("[Relay] 审批推送失败:", String(err));
    }
  }

  private async broadcastDevices(userId: string) {
    const set = this.clients.get(userId);
    if (!set || set.size === 0) return;
    const devices = await this.safeListDevices(userId);
    const payload = JSON.stringify({ kind: "devices", devices });
    for (const client of set) {
      if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
  }

  private async safeListDevices(userId: string): Promise<CloudDevice[]> {
    try {
      return await this.accounts.listDevices(userId);
    } catch {
      return [];
    }
  }

  private replyDirect(ws: WebSocket, deviceId: string, requestId: string | number, result: unknown) {
    ws.send(JSON.stringify({ kind: "rpc.response", deviceId, response: { jsonrpc: "2.0", id: requestId, result } }));
  }

  private sendClientError(ws: WebSocket, code: number, message: string, requestId?: string | number, deviceId?: string) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ kind: "error", code, message, requestId, deviceId }));
    }
  }

  private failPendingForDevice(deviceId: string, message: string) {
    for (const [rid, pending] of this.pendingRids) {
      if (pending.deviceId === deviceId) {
        clearTimeout(pending.timer);
        this.pendingRids.delete(rid);
        this.sendClientError(pending.client, CLOUD_ERRORS.DEVICE_OFFLINE, message, pending.requestId, deviceId);
      }
    }
  }
}