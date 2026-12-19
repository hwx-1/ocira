import type { Server as HttpServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { REMOTE_PROTOCOL_VERSION } from "@myagent/protocol-sdk";
import type { RemoteService } from "./service.js";

/**
 * 远程操作转发中枢：按配对 id 把宿主与客户端的 WebSocket 接在一起，原样转发每一帧。
 *
 * 中继不解析、不存储任何业务帧——它们由两端用配对链接 # 片段里的密钥做 AES-256-GCM 端到端加密，
 * 中继只见密文。唯一由中继自己产生的帧是 `{"sys":"peer","online":bool}`（对端上下线通知）。
 */

interface PairingLink {
  hostId: string;
  host: WebSocket | null;
  client: WebSocket | null;
}

const WS_PATH = "/v1/remote/ws";

export class RemoteHub {
  // 8 MiB 图片附件经 base64、JSON-RPC 与 E2EE 帧封装后约 11 MiB；限制为 16 MiB。
  private wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private links = new Map<string, PairingLink>();

  constructor(private remote: RemoteService) {}

  public attach(server: HttpServer) {
    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== WS_PATH) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
    });
    this.wss.on("connection", (ws, req) => {
      void this.onConnection(ws, req.url ?? "");
    });
  }

  /** 某配对的客户端是否在线（REST 列表展示用） */
  public isClientOnline(pairingId: string): boolean {
    const link = this.links.get(pairingId);
    return Boolean(link?.client && link.client.readyState === WebSocket.OPEN);
  }

  /** 向某台在线宿主推送轻量中继控制帧（如离线指令到达 / 分布式任务到达唤醒） */
  public notifyHost(hostId: string, frame: Record<string, unknown>): boolean {
    const payload = JSON.stringify(frame);
    let delivered = false;
    for (const link of this.links.values()) {
      if (link.hostId === hostId && link.host && link.host.readyState === WebSocket.OPEN) {
        link.host.send(payload);
        delivered = true;
      }
    }
    return delivered;
  }

  /** 向某配对在线客户端推送控制帧（如离线指令执行状态更新） */
  public notifyClient(pairingId: string, frame: Record<string, unknown>): boolean {
    const link = this.links.get(pairingId);
    if (link?.client && link.client.readyState === WebSocket.OPEN) {
      link.client.send(JSON.stringify(frame));
      return true;
    }
    return false;
  }

  /** 撤销配对 / 宿主时主动断开该配对上的所有连接 */
  public dropPairing(pairingId: string) {
    const link = this.links.get(pairingId);
    if (!link) return;
    this.links.delete(pairingId);
    for (const ws of [link.host, link.client]) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.close(4001, "pairing revoked");
    }
  }

  private async onConnection(ws: WebSocket, rawUrl: string) {
    const url = new URL(rawUrl, "http://localhost");
    const role = url.searchParams.get("role");
    const token = url.searchParams.get("token") ?? "";
    const pairingId = url.searchParams.get("pairingId") ?? "";

    // 协议版本闸门：未声明 = v1；超出中继支持的版本直接拒绝（两端再按能力位细粒度协商）
    const protocol = Number(url.searchParams.get("protocol") ?? "1");
    if (!Number.isInteger(protocol) || protocol < 1 || protocol > REMOTE_PROTOCOL_VERSION) {
      ws.send(JSON.stringify({ sys: "error", message: "中继不支持该远控协议版本" }));
      ws.close(4402, "unsupported-protocol");
      return;
    }

    const auth =
      role === "host" && token && pairingId
        ? await this.remote.authHost(token, pairingId)
        : role === "client" && token
          ? await this.remote.authClient(token)
          : null;

    if (!auth) {
      ws.send(JSON.stringify({ sys: "error", message: "远程操作凭证无效或配对已撤销" }));
      ws.close(4401, "unauthorized");
      return;
    }

    let link = this.links.get(auth.pairingId);
    if (!link) {
      link = { hostId: auth.hostId, host: null, client: null };
      this.links.set(auth.pairingId, link);
    }
    // 同一角色重连：旧连接直接让位，避免两条宿主连接互相抢帧
    const previous = link[auth.role];
    const replacedSameHost = auth.role === "host" && Boolean(previous && previous !== ws);
    if (previous && previous !== ws && previous.readyState === WebSocket.OPEN) {
      previous.close(4000, "replaced");
    }
    link[auth.role] = ws;

    if (auth.role === "host") {
      if (!replacedSameHost) {
        this.remote.setHostOnline(auth.hostId, true);
      }
      void this.remote.touchHostOnline(auth.hostId).catch(() => undefined);
    }

    const peer = () => (auth.role === "host" ? link!.client : link!.host);
    const notify = (online: boolean) => {
      const target = peer();
      if (target && target.readyState === WebSocket.OPEN) {
        target.send(JSON.stringify({ sys: "peer", online }));
      }
    };
    notify(true);
    ws.send(JSON.stringify({ sys: "peer", online: Boolean(peer() && peer()!.readyState === WebSocket.OPEN) }));

    ws.on("message", (data, isBinary) => {
      const target = peer();
      if (!target || target.readyState !== WebSocket.OPEN) return;
      target.send(isBinary ? data : data.toString());
    });

    const cleanup = () => {
      const current = this.links.get(auth.pairingId);
      if (!current || current[auth.role] !== ws) return;
      current[auth.role] = null;
      if (auth.role === "host") this.remote.setHostOnline(auth.hostId, false);
      if (!current.host && !current.client) this.links.delete(auth.pairingId);
      else notify(false);
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }
}
