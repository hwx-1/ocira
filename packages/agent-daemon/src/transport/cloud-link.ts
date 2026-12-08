import { WebSocket } from "ws";
import { RelayToAgentSchema } from "@myagent/protocol-sdk";
import { authService } from "../auth/service.js";
import { daemonConfig } from "../config.js";

/**
 * 云端中继链路（商业化跨端遥控）。
 *
 * 桌面 Daemon ──出站 WSS(deviceToken)──▶ cloud-relay ◀── 手机 / 远端 Web(accessToken)
 *
 * 实现方式：进程内回环客户端。
 * - 云端侧：连接 `${CLOUD_RELAY_URL}/v1/relay/agent`，收 rpc.request 信封 / 回传响应与事件；
 * - 本地侧：以普通客户端身份回环连接本机 ws-server（127.0.0.1:DAEMON_PORT），
 *   用进程内可信会话完成 auth.verify —— 完整复用现有鉴权门禁、事件广播、
 *   对话流归属与断连清理逻辑，业务处理器零改动（核壳分离基线）。
 *
 * 请求 id 映射：云端各客户端的 request.id 可能重复，回环时替换为本链路唯一自增 id，
 * 响应回程再还原原始 id，中继按 rid 路由回发起客户端。
 */
export class CloudLink {
  private cloudWs: WebSocket | null = null;
  private localWs: WebSocket | null = null;
  private localAuthed = false;
  private localReqId = 1;
  /** 本地自增 id -> { rid, originalId } */
  private inflight = new Map<number, { rid: string; originalId: string | number }>();
  /** 回环桥就绪前到达的云端请求（welcome 与本地鉴权完成之间存在时间窗） */
  private queued: { rid: string; request: Record<string, unknown> & { id: string | number } }[] = [];
  private reconnectDelay = 3000;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private localToken: string | null = null;

  public static enabled(): boolean {
    return Boolean(daemonConfig.cloudRelayUrl && daemonConfig.cloudDeviceToken);
  }

  public start() {
    if (!CloudLink.enabled()) return;
    console.log(`[CloudLink] 云端中继已配置 → ${daemonConfig.cloudRelayUrl}`);
    this.connectCloud();
  }

  public stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.cloudWs?.close();
    this.localWs?.close();
  }

  private agentUrl(): string {
    const base = daemonConfig.cloudRelayUrl.replace(/\/$/, "").replace(/^http/, "ws");
    return `${base}/v1/relay/agent?token=${encodeURIComponent(daemonConfig.cloudDeviceToken)}`;
  }

  private connectCloud() {
    if (this.stopped) return;
    const ws = new WebSocket(this.agentUrl());
    this.cloudWs = ws;

    ws.on("open", () => {
      this.reconnectDelay = 3000;
      console.log("[CloudLink] 已连接云端中继（等待 welcome）");
    });

    ws.on("message", (raw) => {
      try {
        const parsed = RelayToAgentSchema.safeParse(JSON.parse(raw.toString()));
        if (!parsed.success) return;
        const msg = parsed.data;
        if (msg.kind === "welcome") {
          console.log(`[CloudLink] 设备注册成功: ${msg.deviceId}，手机 / 远端 Web 现在可以远程控制本机`);
          this.ensureLocal();
        } else if (msg.kind === "rpc.request") {
          this.forwardToLocal(msg.rid, msg.request as Record<string, unknown> & { id: string | number });
        }
      } catch (err) {
        console.error("[CloudLink] 云端消息处理失败:", String(err));
      }
    });

    ws.on("close", (code) => {
      this.closeLocal();
      if (code === 4401) {
        console.error("[CloudLink] deviceToken 无效：请在 Web「账号与设备」页重新生成并更新 CLOUD_DEVICE_TOKEN");
        // 凭证错误不做高频重试，5 分钟后再试（期间用户可能已更新配置重启）
        this.scheduleReconnect(300_000);
        return;
      }
      this.scheduleReconnect();
    });

    ws.on("error", (err) => {
      console.error("[CloudLink] 云端连接错误:", err.message);
    });
  }

  private ensureLocal() {
    if (this.localWs && this.localWs.readyState === WebSocket.OPEN) return;
    // 进程内可信会话：无需知道本机访问密码，也不绕过任何鉴权门禁
    if (!this.localToken || !authService.isTokenValid(this.localToken)) {
      this.localToken = authService.createTrustedSession("cloud-link").token;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${daemonConfig.port}`);
    this.localWs = ws;
    this.localAuthed = false;

    ws.on("open", () => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: "cloudlink-auth", method: "auth.verify", params: { token: this.localToken } }));
    });

    ws.on("message", (raw) => {
      try {
        const data = JSON.parse(raw.toString()) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
          result?: { valid?: boolean };
          error?: unknown;
        };
        if (data.id === "cloudlink-auth") {
          this.localAuthed = Boolean(data.result?.valid);
          if (!this.localAuthed) {
            console.error("[CloudLink] 回环鉴权失败，断开重试");
            ws.close();
          } else {
            // 桥就绪：放行 welcome 时间窗内积压的云端请求
            const pending = this.queued.splice(0);
            for (const item of pending) this.forwardToLocal(item.rid, item.request);
          }
          return;
        }
        if (data.method === "daemon.event" && data.params) {
          this.sendCloud({ kind: "event", event: data.params });
          return;
        }
        if (typeof data.id === "number" && this.inflight.has(data.id)) {
          const { rid, originalId } = this.inflight.get(data.id)!;
          this.inflight.delete(data.id);
          this.sendCloud({ kind: "rpc.response", rid, response: { ...data, id: originalId } });
        }
      } catch (err) {
        console.error("[CloudLink] 本地消息处理失败:", String(err));
      }
    });

    ws.on("close", () => {
      this.localAuthed = false;
      this.failAllInflight();
      // 云端仍在线则重建回环（本机 daemon 重启 / 连接抖动）
      if (!this.stopped && this.cloudWs?.readyState === WebSocket.OPEN) {
        setTimeout(() => this.ensureLocal(), 2000);
      }
    });

    ws.on("error", (err) => {
      console.error("[CloudLink] 回环连接错误:", err.message);
    });
  }

  private forwardToLocal(rid: string, request: Record<string, unknown> & { id: string | number }) {
    if (!this.localWs || this.localWs.readyState !== WebSocket.OPEN || !this.localAuthed) {
      if (this.cloudWs?.readyState === WebSocket.OPEN && this.queued.length < 100) {
        // 回环桥建立中：入队等待，鉴权成功后按序放行（中继侧有 120s 超时兜底）
        this.queued.push({ rid, request });
        this.ensureLocal();
        return;
      }
      this.sendCloud({
        kind: "rpc.response",
        rid,
        response: { jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "桌面端执行引擎尚未就绪，请稍后重试" } }
      });
      return;
    }
    const localId = this.localReqId++;
    this.inflight.set(localId, { rid, originalId: request.id });
    this.localWs.send(JSON.stringify({ ...request, id: localId }));
  }

  private sendCloud(payload: Record<string, unknown>) {
    if (this.cloudWs?.readyState === WebSocket.OPEN) {
      this.cloudWs.send(JSON.stringify(payload));
    }
  }

  private failAllInflight() {
    for (const [, { rid, originalId }] of this.inflight) {
      this.sendCloud({
        kind: "rpc.response",
        rid,
        response: { jsonrpc: "2.0", id: originalId, error: { code: -32603, message: "桌面端内部连接中断" } }
      });
    }
    this.inflight.clear();
  }

  private closeLocal() {
    if (this.localWs) {
      this.localWs.removeAllListeners();
      try {
        this.localWs.close();
      } catch {
        /* noop */
      }
      this.localWs = null;
      this.localAuthed = false;
      this.inflight.clear();
      this.queued.length = 0;
    }
  }

  private scheduleReconnect(delay?: number) {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const wait = delay ?? this.reconnectDelay;
    this.reconnectTimer = setTimeout(() => this.connectCloud(), wait);
    if (!delay) {
      console.log(`[CloudLink] ${Math.round(wait / 1000)}s 后重连云端中继`);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30_000);
    }
  }
}