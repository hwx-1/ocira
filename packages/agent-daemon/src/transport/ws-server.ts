import { admissions } from "../db/offline-inbox.js";
import { randomUUID } from "node:crypto";
import { engineSettings } from "../system/settings.js";
import { RemotePolicy } from "../system/remote-policy.js";
import { acceptUpgrade, canListen, loopback } from "./connection-policy.js";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { AUTH_RPC_ERRORS, GIT_COLLAB_METHOD_NAMES, NOT_IMPLEMENTED_RPC_ERROR, RpcRequestSchema, RpcError, type RpcFailure } from "@myagent/protocol-sdk";
import { namedAgentOwner } from "./named-agent-runtime.js";
import { AuthRpcError, authService } from "../auth/service.js";
import { daemonConfig } from "../config.js";
import type { RpcContext } from "./rpc/context.js";
import { unknownMethodMessage } from "./rpc/registry.js";
import { DaemonRuntime } from "./runtime/daemon-runtime.js";

// 先读取请求编号，保证旧版和未知方法也能收到对应回复。业务分发仍受 SDK 的方法列表约束。
const RpcEnvelopeSchema = RpcRequestSchema.extend({ method: z.string() });
const RpcHeaderSchema = RpcEnvelopeSchema.omit({ params: true });

/**
 * stdio 模式下的虚拟客户端：只实现 ws-server 用到的那部分 WebSocket 成员
 * （send / readyState / on），复用统一的鉴权和 RPC 分发逻辑。
 * 发送 = 写入 stdout 一行；接收 = stdin 每行投递一次 message。
 */
class StdioClient {
  public readyState: number = WebSocket.OPEN;
  private messageHandlers: ((raw: unknown) => void)[] = [];
  private closeHandlers: (() => void)[] = [];

  public send(data: string) {
    process.stdout.write(`${data}\n`);
  }

  public on(event: "message" | "close", handler: (arg?: unknown) => void) {
    if (event === "message") this.messageHandlers.push(handler as (raw: unknown) => void);
    else this.closeHandlers.push(handler as () => void);
  }

  public deliver(line: string) {
    for (const handler of this.messageHandlers) handler(line);
  }

  public disconnect() {
    this.readyState = WebSocket.CLOSED;
    for (const handler of this.closeHandlers) handler();
    this.closeHandlers = [];
  }
}

export class DaemonControlHub {
  private readonly runtime: DaemonRuntime;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  /** 已完成连接级鉴权的 socket -> 会话 Token（未初始化密码时所有连接视为已鉴权） */
  private readonly authedSockets = new Map<WebSocket, string>();
  /** 远程操作配对进来的连接：配对即授权（能力范围由远程同步范围白名单约束） */
  private readonly trustedSockets = new WeakSet<WebSocket>();
  /** 远控连接 -> 配对 id（事件流背压 / 订阅归属用） */
  private readonly remotePairingIds = new WeakMap<WebSocket, string>();
  /** 端口绑定结果：true = 启动成功；false = 端口被占用（已有实例）或启动失败 */
  public readonly ready: Promise<boolean>;

  /**
   * 传输方式：
   * - ws：独立服务（CLI / 服务化部署），监听端口，保留 /health 与单实例守卫；
   * - stdio：桌面端持有的子进程，不监听任何端口，由 Tauri 经 stdin/stdout 驱动同一条连接。
   */
  private readonly transport: "ws" | "stdio";

  constructor(transport: "ws" | "stdio" = "ws") {
    this.transport = transport;
    this.runtime = new DaemonRuntime({
      transport,
      clients: this.clients,
      remotePairingIds: this.remotePairingIds,
      isAuthed: client => this.isAuthed(client),
      isStdio: client => client instanceof StdioClient,
      agentOwner: client => this.agentOwner(client),
      sendTo: (client, event) => this.sendTo(client, event),
      hasOnlineClients: () => this.hasOnlineClients()
    });
    this.wss = new WebSocketServer({ noServer: true });
    let listening: Promise<boolean>;
    if (transport === "stdio") {
      // 零端口模式：连接在 attachStdio() 时接入
      listening = Promise.resolve(true);
    } else {
      if (!canListen(daemonConfig.host, authService.isInitialized())) {
        throw new Error("非回环监听要求先在本机设置访问密码");
      }
      // 裸 HTTP 只提供一个无鉴权的 /health（版本/存活探测），其余请求仍要求升级为 WebSocket
      const httpServer = createServer((req, res) => {
        if (req.method === "GET" && req.url?.split("?")[0] === "/health") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(this.runtime.health()));
          return;
        }
        res.writeHead(426, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Upgrade Required");
      });
      httpServer.on("upgrade", (req, socket, head) => {
        if (!acceptUpgrade(req.socket.remoteAddress, req.headers.host, req.headers.origin, authService.isInitialized())) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          return;
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
      });
      listening = new Promise<boolean>((resolve) => {
        httpServer.once("listening", () => resolve(true));
        httpServer.once("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "EADDRINUSE") {
            console.log(
              `[Daemon] 端口 ${daemonConfig.port} 已被占用：已有 daemon 实例在运行，本进程退出（单实例保护）`
            );
          } else {
            console.error(`[Daemon] WebSocket 服务启动失败: ${err.message}`);
          }
          resolve(false);
        });
        httpServer.listen(daemonConfig.port, daemonConfig.host);
      });
    }
    this.bindEvents();
    this.runtime.start();
    this.ready = listening.then(ok => {
      if (ok) this.runtime.onReady();
      return ok;
    });
  }

  /**
   * stdio 模式启动：把 stdin 的每一行投递给与 WebSocket 完全相同的连接处理逻辑，
   * 响应与事件写回 stdout。父进程（桌面端）退出导致 stdin EOF 时，本进程同步退出，
   * 因此不会留下孤儿引擎。
   */
  public attachStdio() {
    if (this.transport !== "stdio") throw new Error("attachStdio 仅适用于 stdio 传输模式");
    const client = new StdioClient();
    // 复用同一条连接处理链路：直接向 wss 投递一次 connection 事件
    this.wss.emit("connection", client as unknown as WebSocket, { socket: { remoteAddress: "stdio" } });

    const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
    reader.on("line", (line) => {
      if (!line.trim()) return;
      client.deliver(line);
    });
    reader.on("close", () => {
      client.disconnect();
      process.exit(0);
    });
  }

  /**
   * 连接是否已鉴权。未设置访问密码前保持开放接入（兼容历史 Web / CLI）；
   * 设置后必须 login / verify，且会话 Token 过期即失效。
   * 经远程操作配对进来的连接（attachClient({ trusted: true })）视为已授权：
   * 配对码由桌面端本人生成、中继已校验同一云账号，能力范围另由同步范围白名单约束。
   */
  private isAuthed(ws: WebSocket): boolean {
    if (this.trustedSockets.has(ws)) return true;
    if (authService.isOpenAccess()) return !this.remotePairingIds.has(ws);
    const token = this.authedSockets.get(ws);
    if (!token) return false;
    if (!authService.isTokenValid(token)) {
      this.authedSockets.delete(ws);
      return false;
    }
    return true;
  }

  /**
   * 接入一条非 WebSocket 传输的连接（远程操作配对客户端）。
   * 与 stdio 虚拟客户端同路：直接向 wss 投递 connection 事件，RPC 分发逻辑完全复用。
   */
  public attachClient(client: WebSocket, opts?: { trusted?: boolean; remoteAddress?: string; pairingId?: string }) {
    if (opts?.trusted && !opts.pairingId && !admissions.has(client)) throw new Error("远程连接缺少配对身份");
    if (opts?.trusted) this.trustedSockets.add(client);
    if (opts?.pairingId) this.remotePairingIds.set(client, opts.pairingId);
    this.wss.emit("connection", client, { socket: { remoteAddress: opts?.remoteAddress ?? "virtual" } });
  }

  /** 只向本机客户端推送状态通知（如远程配对/上下线变更），不经远控转发 */
  public emitLocalEvent(event: Record<string, unknown>) {
    for (const client of this.clients) {
      if (!this.remotePairingIds.has(client)) this.sendTo(client, event);
    }
  }

  /** 对话流事件只发给发起请求的客户端，避免多端互串 */
  private sendTo(ws: WebSocket, event: unknown) {
    if (ws.readyState === WebSocket.OPEN && this.isAuthed(ws)) {
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "daemon.event", params: event }));
    }
  }

  private agentOwner(ws: WebSocket) {
    return ws instanceof StdioClient && !this.remotePairingIds.has(ws) ? namedAgentOwner() : undefined;
  }

  /** 是否有已鉴权的在线客户端（决定是否需要发系统通知兜底提醒） */
  private hasOnlineClients(): boolean {
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN && this.isAuthed(client)) return true;
    }
    return false;
  }

  private bindEvents() {
    this.wss.on("connection", (ws, req) => {
      // A network login verifies a password, never a pairing or local ownership.
      if (req.headers && !loopback(req.socket.remoteAddress)) {
        this.remotePairingIds.set(ws, "network:" + randomUUID());
        const initial = JSON.stringify(engineSettings.get().remote);
        const unsubscribe = engineSettings.onChange(settings => {
          if (initial !== JSON.stringify(settings.remote)) ws.close(1008, "Permissions changed");
        });
        ws.once("close", unsubscribe);
      }
      // A mailbox admission authenticates exactly one queued command. It has
      // no interactive peer, event subscription or online presence.
      if (!admissions.has(ws)) this.clients.add(ws);
      console.log(`[Daemon] 终端接入: ${req.socket.remoteAddress} (在线: ${this.clients.size})`);

      const localClient = ws instanceof StdioClient || (!this.trustedSockets.has(ws) &&
        ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") && !req.headers?.origin);
      ws.on("close", () => {
        this.clients.delete(ws);
        this.authedSockets.delete(ws);
        this.runtime.disconnect(ws);
      });
      ws.on("message", raw => void this.dispatch(ws, raw.toString(), localClient));
    });
  }

  private handleAuth(ws: WebSocket, method: string, params: RpcContext["params"], reply: RpcContext["reply"]): boolean {
    switch (method) {
      case "auth.status":
        reply(authService.status(this.isAuthed(ws)));
        return true;
      case "auth.setup":
      case "auth.login": {
        const session = method === "auth.setup" ? authService.setup(params) : authService.login(params);
        this.authedSockets.set(ws, session.token);
        reply(session);
        return true;
      }
      case "auth.verify": {
        const result = authService.verify(params);
        if (result.valid) this.authedSockets.set(ws, String(params.token));
        reply(result);
        return true;
      }
      case "auth.logout": {
        const result = authService.logout(params);
        if (this.authedSockets.get(ws) === String(params.token)) this.authedSockets.delete(ws);
        this.runtime.onLogout();
        reply(result);
        return true;
      }
      default:
        return false;
    }
  }

  private async dispatch(ws: WebSocket, raw: string, localClient: boolean) {
    let id: string | number | null = null;
    const reply: RpcContext["reply"] = result => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    let requestId: string | undefined;
    const fail = (error: RpcFailure) => {
      const failure = RpcError.from(error, requestId);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, error: {
        code: failure.code, message: failure.message, data: failure.data, source: failure.source,
        acceptance: failure.acceptance, retryable: failure.retryable, requestId: failure.requestId
      } }));
    };
    try {
      let envelope: unknown;
      try { envelope = JSON.parse(raw); }
      catch { return fail({ code: -32700, message: "Parse error" }); }
      const parsed = RpcEnvelopeSchema.safeParse(envelope);
      if (!parsed.success) {
        const header = RpcHeaderSchema.safeParse(envelope);
        if (header.success) {
          id = header.data.id;
          return fail({ code: -32602, message: "RPC 参数必须是对象" });
        }
        return fail({ code: -32600, message: "Invalid RPC Request" });
      }
      id = parsed.data.id;
      const { method, params = {} } = parsed.data;

      if (typeof params.requestId === "string" && params.requestId.length <= 128) requestId = params.requestId;
      const remote = this.remotePairingIds.has(ws) || admissions.has(ws);
      if (!this.trustedSockets.has(ws) && !(remote && method === "auth.setup") &&
          this.handleAuth(ws, method, params, reply)) return;
      if (method !== "system.ping" && !this.isAuthed(ws)) {
        return fail({ code: AUTH_RPC_ERRORS.UNAUTHORIZED, message: "连接未鉴权，请先登录（auth.login / auth.verify）" });
      }

      const parsedMethod = RpcRequestSchema.shape.method.safeParse(method);
      if (!parsedMethod.success && !GIT_COLLAB_METHOD_NAMES.includes(method)) return fail({ code: -32601, message: unknownMethodMessage(method) });
      const handle = this.runtime.routes.get(method);
      if (!handle) return fail({ code: NOT_IMPLEMENTED_RPC_ERROR, message: "当前引擎暂不支持此方法" });
      if (remote) {
        const denial = new RemotePolicy(undefined, this.remotePairingIds.get(ws)).denial(method, params);
        if (denial) return fail({ code: -32001, message: denial });
      }
      await handle({
        method: method as RpcContext["method"], params, ws, localClient,
        stdio: ws instanceof StdioClient,
        remote,
        pairingId: this.remotePairingIds.get(ws),
        clientOwner: () => this.agentOwner(ws),
        reply, fail,
        notify: event => this.sendTo(ws, event)
      });
    } catch (err) {
      if (err instanceof RpcError) return fail(err);
      if (err instanceof AuthRpcError) return fail({ code: err.code, message: err.message });
      if (err instanceof Error && err.name === "ZodError") {
        return fail({ code: -32602, message: `参数不合法: ${err.message}` });
      }
      fail({ code: -32603, message: String(err) });
    }
  }
}
